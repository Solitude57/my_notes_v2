/**
 * 灵感笔记 - 云端数据库版（Supabase）
 * - 登录/注册（邮箱+密码）
 * - 私密/公开（公开只读，RLS 保证权限）
 */

import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

const DEFAULT_COLOR = '#6C5CE7';
const IMAGE_MAX_DIMENSION = 1600;
const IMAGE_QUALITY = 0.85;

const MAX_TAGS = 8;
const MAX_TAG_LENGTH = 16;

const VIEWER_MIN_SCALE = 1;
const VIEWER_MAX_SCALE = 5;
const VIEWER_ZOOM_STEP = 1.25;

const LAST_EMAIL_STORAGE_KEY = 'inspire-notes:last-email';

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}


function isSupabaseConfigured() {
    return (
        typeof SUPABASE_URL === 'string' &&
        SUPABASE_URL.startsWith('https://') &&
        !SUPABASE_URL.includes('YOUR_PROJECT') &&
        typeof SUPABASE_ANON_KEY === 'string' &&
        SUPABASE_ANON_KEY.length > 20 &&
        !SUPABASE_ANON_KEY.includes('YOUR_SUPABASE')
    );
}

function normalizeString(value) {
    return String(value ?? '').trim();
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = String(text ?? '');
    return div.innerHTML;
}

function uniqueStrings(items) {
    const seen = new Set();
    const result = [];
    for (const item of items) {
        const value = normalizeString(item);
        if (!value) continue;
        const key = value.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(value);
    }
    return result;
}

function parseTags(input) {
    const raw = normalizeString(input);
    if (!raw) return [];
    const parts = raw
        .split(/[,，]/g)
        .map((t) => normalizeString(t))
        .filter(Boolean)
        .map((t) => (t.length > MAX_TAG_LENGTH ? t.slice(0, MAX_TAG_LENGTH) : t));
    return uniqueStrings(parts).slice(0, MAX_TAGS);
}

function formatDateTime(value) {
    const ms = typeof value === 'number' ? value : Date.parse(String(value));
    const dt = new Date(ms);
    if (Number.isNaN(dt.getTime())) return '';
    return dt.toLocaleString('zh-CN', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
    });
}

async function fetchIpLocation() {
    const timeoutMs = 4500;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
        const resp = await fetch('https://ipapi.co/json/', {
            headers: { Accept: 'application/json' },
            signal: controller?.signal
        });

        if (!resp.ok) throw new Error(`ipapi failed: ${resp.status}`);
        const data = await resp.json();

        const ip = normalizeString(data?.ip);
        const parts = [data?.country_name, data?.region, data?.city]
            .map((value) => normalizeString(value))
            .filter(Boolean);

        return { ip, location: parts.join(' ') };
    } catch (err) {
        console.warn('IP lookup failed', err);
        return { ip: '', location: '' };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
        reader.readAsDataURL(file);
    });
}

function readFileAsText(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
        reader.readAsText(file);
    });
}

function loadImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Failed to load image'));
        img.src = src;
    });
}

async function compressImageFileToDataUrl(file) {
    const originalDataUrl = await readFileAsDataUrl(file);
    const img = await loadImage(originalDataUrl);

    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;

    if (!srcW || !srcH) return originalDataUrl;

    const scale = Math.min(1, IMAGE_MAX_DIMENSION / Math.max(srcW, srcH));
    const targetW = Math.max(1, Math.round(srcW * scale));
    const targetH = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;

    const ctx = canvas.getContext('2d');
    if (!ctx) return originalDataUrl;

    ctx.drawImage(img, 0, 0, targetW, targetH);

    return canvas.toDataURL('image/jpeg', IMAGE_QUALITY);
}

function safeJsonParse(raw) {
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

function getDisplayNameFromUser(user) {
    const name = normalizeString(user?.user_metadata?.display_name);
    if (name) return name;
    const email = normalizeString(user?.email);
    if (email.includes('@')) return email.split('@')[0];
    return email || '用户';
}

class NotesApp {
    constructor(supabase) {
        this.supabase = supabase;

        this.session = null;
        this.user = null;

        this.viewMode = 'public';
        this.searchQuery = '';
        this.sortMode = 'updated_desc';

        this.notes = [];

        this.editingNote = null;
        this.currentImage = null;
        this.selectedColor = DEFAULT_COLOR;

        this.authMode = 'login';
        this.hasWarnedConfig = false;

        this.viewerScale = VIEWER_MIN_SCALE;
        this.viewerTranslateX = 0;
        this.viewerTranslateY = 0;
        this.viewerPointers = new Map();
        this.viewerPan = { active: false, pointerId: null, startX: 0, startY: 0, startTx: 0, startTy: 0 };
        this.viewerPinch = { active: false, startDistance: 0, startScale: VIEWER_MIN_SCALE };
        this.bodyOverflowBeforeViewer = '';

        this.onlineChannel = null;
        this.presenceKey = null;



        this.cacheDom();
        this.bindEvents();
        this.bootstrap();
    }

    cacheDom() {
        this.grid = document.getElementById('notes-grid');
        this.emptyStateTemplate = document.getElementById('empty-state-template');
        this.noResultsTemplate = document.getElementById('no-results-template');
        this.noteCount = document.getElementById('note-count');
        this.onlineIndicator = document.getElementById('online-indicator');
        this.loginIndicator = document.getElementById('login-indicator');

        this.searchInput = document.getElementById('search-input');
        this.clearSearchBtn = document.getElementById('clear-search-btn');
        this.sortSelect = document.getElementById('sort-select');

        this.viewMyBtn = document.getElementById('view-my-btn');
        this.viewPublicBtn = document.getElementById('view-public-btn');

        this.noteActions = document.getElementById('note-actions');
        this.userActions = document.getElementById('user-actions');
        this.authActions = document.getElementById('auth-actions');

        this.exportBtn = document.getElementById('export-btn');
        this.importFile = document.getElementById('import-file');
        this.clearAllBtn = document.getElementById('clear-all-btn');
        this.addBtn = document.getElementById('add-note-btn');

        this.userName = document.getElementById('user-name');
        this.profileBtn = document.getElementById('profile-btn');
        this.signoutBtn = document.getElementById('signout-btn');
        this.loginHistoryBtn = document.getElementById('login-history-btn');

        this.openLoginBtn = document.getElementById('open-login-btn');
        this.openRegisterBtn = document.getElementById('open-register-btn');

        this.modal = document.getElementById('note-modal');
        this.modalTitle = document.getElementById('modal-title');
        this.modalBadge = document.getElementById('modal-badge');
        this.closeBtn = document.getElementById('close-modal-btn');
        this.saveBtn = document.getElementById('save-note-btn');
        this.deleteBtn = document.getElementById('delete-note-btn');

        this.titleInput = document.getElementById('note-title');
        this.noteInput = document.getElementById('note-text');
        this.tagsInput = document.getElementById('note-tags');
        this.pinnedInput = document.getElementById('note-pinned');
        this.publicInput = document.getElementById('note-public');

        this.uploadArea = document.getElementById('drop-zone');
        this.fileInput = document.getElementById('image-upload');
        this.previewContainer = document.getElementById('image-preview-container');
        this.previewImg = document.getElementById('image-preview');
        this.removeImgBtn = document.getElementById('remove-image-btn');
        this.uploadPlaceholder = document.querySelector('.upload-placeholder');

        this.toastContainer = document.getElementById('toast-container');

        this.loginHistoryModal = document.getElementById('login-history-modal');
        this.closeLoginHistoryBtn = document.getElementById('close-login-history-btn');
        this.loginHistoryList = document.getElementById('login-history-list');
        this.loginHistoryEmpty = document.getElementById('login-history-empty');

        this.imageViewer = document.getElementById('image-viewer');
        this.viewerImage = document.getElementById('viewer-image');
        this.closeImageViewerBtn = document.getElementById('close-image-viewer-btn');

        this.zoomOutBtn = document.getElementById('viewer-zoom-out-btn');
        this.zoomResetBtn = document.getElementById('viewer-zoom-reset-btn');
        this.zoomInBtn = document.getElementById('viewer-zoom-in-btn');

        this.authModal = document.getElementById('auth-modal');
        this.authModalTitle = document.getElementById('auth-modal-title');
        this.closeAuthModalBtn = document.getElementById('close-auth-modal-btn');
        this.authTabLogin = document.getElementById('auth-tab-login');
        this.authTabRegister = document.getElementById('auth-tab-register');
        this.authForm = document.getElementById('auth-form');
        this.authNameGroup = document.getElementById('auth-name-group');
        this.authNameInput = document.getElementById('auth-name');
        this.authEmailInput = document.getElementById('auth-email');
        this.authPasswordInput = document.getElementById('auth-password');
        this.authSubmitBtn = document.getElementById('auth-submit-btn');
        this.authMessage = document.getElementById('auth-message');

        this.resendConfirmBtn = document.getElementById('resend-confirm-btn');

        this.oauthGithubBtn = document.getElementById('oauth-github-btn');

        this.colorButtons = Array.from(document.querySelectorAll('.color-btn'));
    }

    bindEvents() {
        this.searchInput.addEventListener('input', () => {
            this.searchQuery = this.searchInput.value;
            this.render();
        });

        this.clearSearchBtn.addEventListener('click', () => {
            this.searchQuery = '';
            this.searchInput.value = '';
            this.render();
            this.searchInput.focus();
        });

        this.sortSelect.addEventListener('change', () => {
            this.sortMode = this.sortSelect.value;
            this.refresh();
        });

        this.viewMyBtn.addEventListener('click', () => this.setViewMode('my'));
        this.viewPublicBtn.addEventListener('click', () => this.setViewMode('public'));

        this.addBtn.addEventListener('click', () => {
            if (!this.user) {
                this.openAuthModal('login');
                this.showToast('请先登录后再创建笔记', 'info');
                return;
            }
            this.openNoteModal(null);
        });

        this.exportBtn.addEventListener('click', () => this.exportNotes());

        this.importFile.addEventListener('change', async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            await this.importNotesFromFile(file);
            e.target.value = '';
        });

        this.clearAllBtn.addEventListener('click', () => this.clearAll());

        this.profileBtn.addEventListener('click', () => this.updateDisplayName());
        this.signoutBtn.addEventListener('click', () => this.signOut());

        if (this.loginHistoryBtn) {
            this.loginHistoryBtn.addEventListener('click', () => this.openLoginHistoryModal());
        }

        if (this.closeLoginHistoryBtn) {
            this.closeLoginHistoryBtn.addEventListener('click', () => this.closeLoginHistoryModal());
        }

        if (this.loginHistoryModal) {
            this.loginHistoryModal.addEventListener('click', (e) => {
                if (e.target === this.loginHistoryModal) this.closeLoginHistoryModal();
            });
        }

        this.openLoginBtn.addEventListener('click', () => this.openAuthModal('login'));
        this.openRegisterBtn.addEventListener('click', () => this.openAuthModal('register'));

        // Note modal
        this.closeBtn.addEventListener('click', () => this.closeNoteModal());
        this.modal.addEventListener('click', (e) => {
            if (e.target === this.modal) this.closeNoteModal();
        });

        if (this.closeImageViewerBtn) {
            this.closeImageViewerBtn.addEventListener('click', () => this.closeImageViewer());
        }

        if (this.imageViewer) {
            this.imageViewer.addEventListener('click', (e) => {
                if (e.target === this.imageViewer) this.closeImageViewer();
            });

            this.imageViewer.addEventListener(
                'wheel',
                (e) => {
                    if (this.imageViewer.classList.contains('hidden')) return;
                    e.preventDefault();
                    const factor = e.deltaY < 0 ? VIEWER_ZOOM_STEP : 1 / VIEWER_ZOOM_STEP;
                    this.setViewerScale(this.viewerScale * factor, { keepTranslate: true });
                },
                { passive: false }
            );
        }

        if (this.zoomOutBtn) this.zoomOutBtn.addEventListener('click', () => this.zoomViewerOut());
        if (this.zoomResetBtn) this.zoomResetBtn.addEventListener('click', () => this.resetViewerZoom());
        if (this.zoomInBtn) this.zoomInBtn.addEventListener('click', () => this.zoomViewerIn());

        if (this.viewerImage) {
            this.viewerImage.addEventListener('dblclick', (e) => {
                e.preventDefault();
                this.toggleViewerZoom();
            });

            this.viewerImage.addEventListener('pointerdown', (e) => this.onViewerPointerDown(e));
            this.viewerImage.addEventListener('pointermove', (e) => this.onViewerPointerMove(e));
            this.viewerImage.addEventListener('pointerup', (e) => this.onViewerPointerUp(e));
            this.viewerImage.addEventListener('pointercancel', (e) => this.onViewerPointerUp(e));
        }

        this.saveBtn.addEventListener('click', () => this.saveFromModal());
        this.deleteBtn.addEventListener('click', () => this.deleteCurrentNote());

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                if (this.imageViewer && !this.imageViewer.classList.contains('hidden')) {
                    this.closeImageViewer();
                    return;
                }

                if (!this.modal.classList.contains('hidden')) this.closeNoteModal();
                if (!this.authModal.classList.contains('hidden')) this.closeAuthModal();
                if (this.loginHistoryModal && !this.loginHistoryModal.classList.contains('hidden')) this.closeLoginHistoryModal();
            }

            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !this.modal.classList.contains('hidden')) {
                this.saveFromModal();
            }
        });

        // Upload
        this.uploadArea.addEventListener('click', (e) => {
            if (e.target === this.removeImgBtn) return;
            if (this.isNoteModalReadOnly()) return;
            this.fileInput.click();
        });

        this.uploadArea.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (this.isNoteModalReadOnly()) return;
                this.fileInput.click();
            }
        });

        this.uploadArea.addEventListener('dragover', (e) => {
            e.preventDefault();
            if (this.isNoteModalReadOnly()) return;
            this.uploadArea.classList.add('drag-over');
        });

        this.uploadArea.addEventListener('dragleave', () => {
            this.uploadArea.classList.remove('drag-over');
        });

        this.uploadArea.addEventListener('drop', (e) => {
            e.preventDefault();
            this.uploadArea.classList.remove('drag-over');
            if (this.isNoteModalReadOnly()) return;
            const file = e.dataTransfer.files?.[0];
            if (file) this.handleImageUpload(file);
        });

        this.fileInput.addEventListener('change', (e) => {
            if (this.isNoteModalReadOnly()) return;
            const file = e.target.files?.[0];
            if (file) this.handleImageUpload(file);
        });

        this.removeImgBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this.isNoteModalReadOnly()) return;
            this.clearImage();
        });

        this.previewImg.addEventListener('click', (e) => {
            if (!this.previewImg.src) return;
            e.stopPropagation();
            this.openImageViewer(this.previewImg.src);
        });

        this.colorButtons.forEach((btn) => {
            btn.addEventListener('click', () => {
                if (this.isNoteModalReadOnly()) return;
                this.setColor(btn.dataset.color || DEFAULT_COLOR);
            });
        });

        // Auth modal
        this.closeAuthModalBtn.addEventListener('click', () => this.closeAuthModal());
        this.authModal.addEventListener('click', (e) => {
            if (e.target === this.authModal) this.closeAuthModal();
        });

        this.authTabLogin.addEventListener('click', () => this.setAuthMode('login'));
        this.authTabRegister.addEventListener('click', () => this.setAuthMode('register'));

        this.authForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            await this.submitAuth();
        });

        if (this.resendConfirmBtn) {
            this.resendConfirmBtn.addEventListener('click', () => this.resendConfirmationEmail());
        }

        if (this.oauthGithubBtn) {
            this.oauthGithubBtn.addEventListener('click', () => this.signInWithOAuth('github'));
        }
    }

    async bootstrap() {
        const { data } = await this.supabase.auth.getSession();
        this.session = data.session;
        this.user = data.session?.user ?? null;

        this.onAuthChanged('INITIAL', null);

        this.supabase.auth.onAuthStateChange((event, session) => {
            const prevUserId = this.user?.id ?? null;
            this.session = session;
            this.user = session?.user ?? null;
            this.onAuthChanged(event, prevUserId);
        });
    }

    onAuthChanged(event, prevUserId) {
        const loggedIn = Boolean(this.user);

        this.authActions.classList.toggle('hidden', loggedIn);
        this.userActions.classList.toggle('hidden', !loggedIn);
        this.noteActions.classList.toggle('hidden', !loggedIn);

        if (loggedIn) {
            this.userName.textContent = getDisplayNameFromUser(this.user);
            this.syncProfile();

            if (this.loginIndicator) {
                this.loginIndicator.classList.remove('hidden');
            }
        } else if (this.loginIndicator) {
            this.loginIndicator.textContent = '';
            this.loginIndicator.classList.add('hidden');
        }

        if (!loggedIn) {
            this.closeLoginHistoryModal();
        }

        this.initPresence();

        if (loggedIn) {
            if (event === 'SIGNED_IN') {
                this.recordLoginHistory();
            } else {
                this.loadLatestLoginInfo();
            }
        }

        const currentUserId = this.user?.id ?? null;
        const userChanged = Boolean(loggedIn && prevUserId && currentUserId && prevUserId !== currentUserId);

        if (!loggedIn) {
            this.viewMode = 'public';
        } else if (!prevUserId || userChanged || event === 'INITIAL') {
            this.viewMode = 'my';
        }

        this.updateViewButtons();
        this.refresh();
    }

    updateViewButtons() {
        const isMy = this.viewMode === 'my';

        this.viewMyBtn.classList.toggle('active', isMy);
        this.viewPublicBtn.classList.toggle('active', !isMy);

        this.viewMyBtn.setAttribute('aria-selected', String(isMy));
        this.viewPublicBtn.setAttribute('aria-selected', String(!isMy));

        if (!this.user) {
            this.viewMyBtn.classList.add('disabled');
            this.viewMyBtn.setAttribute('aria-disabled', 'true');
        } else {
            this.viewMyBtn.classList.remove('disabled');
            this.viewMyBtn.removeAttribute('aria-disabled');
        }
    }

    async setViewMode(mode) {
        if (mode === this.viewMode) return;

        if (mode === 'my' && !this.user) {
            this.openAuthModal('login');
            this.showToast('登录后才能查看“我的”', 'info');
            return;
        }

        this.viewMode = mode;
        this.updateViewButtons();
        await this.refresh();
    }

    setAuthMode(mode) {
        this.authMode = mode;

        const isLogin = mode === 'login';
        this.authTabLogin.classList.toggle('active', isLogin);
        this.authTabRegister.classList.toggle('active', !isLogin);
        this.authTabLogin.setAttribute('aria-selected', String(isLogin));
        this.authTabRegister.setAttribute('aria-selected', String(!isLogin));

        this.authNameGroup.classList.toggle('hidden', isLogin);

        this.authModalTitle.textContent = isLogin ? '登录' : '注册';
        this.authSubmitBtn.textContent = isLogin ? '登录' : '注册';

        this.authPasswordInput.setAttribute('autocomplete', isLogin ? 'current-password' : 'new-password');

        this.setAuthMessage('');
        this.setResendConfirmVisible(false);

        try {
            const lastEmail = normalizeString(localStorage.getItem(LAST_EMAIL_STORAGE_KEY));
            if (lastEmail && this.authEmailInput && !this.authEmailInput.value) {
                this.authEmailInput.value = lastEmail;
            }
        } catch {}

        setTimeout(() => {
            (isLogin ? this.authEmailInput : this.authNameInput).focus();
        }, 0);
    }

    openAuthModal(mode = 'login') {
        this.authModal.classList.remove('hidden');
        this.setAuthMode(mode);
    }

    closeAuthModal() {
        this.authModal.classList.add('hidden');
        this.authForm.reset();
        this.setAuthMessage('');
        this.setResendConfirmVisible(false);
    }

    setAuthMessage(message, type = 'info') {
        if (!message) {
            this.authMessage.textContent = '';
            this.authMessage.className = 'auth-message';
            return;
        }

        this.authMessage.textContent = message;
        this.authMessage.className = `auth-message auth-${type}`;
    }

    setResendConfirmVisible(visible) {
        if (!this.resendConfirmBtn) return;
        this.resendConfirmBtn.classList.toggle('hidden', !visible);
    }

    async resendConfirmationEmail() {
        if (!isSupabaseConfigured()) {
            this.setAuthMessage('\u8bf7\u5148\u5728 scripts/config.js \u586b\u5199 Supabase \u914d\u7f6e\u3002', 'error');
            return;
        }

        const email = normalizeString(this.authEmailInput.value);
        if (!email) {
            this.setAuthMessage('\u8bf7\u5148\u8f93\u5165\u90ae\u7bb1\u3002', 'error');
            return;
        }

        if (!this.resendConfirmBtn) return;
        this.resendConfirmBtn.disabled = true;

        try {
            const emailRedirectTo = window.location.origin + window.location.pathname;
            const { error } = await this.supabase.auth.resend({
                type: 'signup',
                email,
                options: { emailRedirectTo }
            });
            if (error) {
                this.setAuthMessage(error.message, 'error');
                return;
            }

            this.setAuthMessage('\u5df2\u53d1\u9001\uff0c\u8bf7\u68c0\u67e5\u90ae\u7bb1\uff08\u542b\u5783\u573e\u90ae\u4ef6\u7bb1\uff09\u3002', 'success');
        } finally {
            this.resendConfirmBtn.disabled = false;
        }
    }

    async signInWithOAuth(provider) {
        if (!isSupabaseConfigured()) {
            this.setAuthMessage('\u8bf7\u5148\u5728 scripts/config.js \u586b\u5199 Supabase \u914d\u7f6e\u3002', 'error');
            return;
        }

        const redirectTo = window.location.origin + window.location.pathname;

        const { error } = await this.supabase.auth.signInWithOAuth({
            provider,
            options: { redirectTo }
        });

        if (error) {
            this.setAuthMessage(error.message, 'error');
        }
    }

    async submitAuth() {
        if (!isSupabaseConfigured()) {
            this.setAuthMessage('请先在 scripts/config.js 填写 Supabase 配置。', 'error');
            return;
        }

        const email = normalizeString(this.authEmailInput.value);
        const password = normalizeString(this.authPasswordInput.value);

        if (!email || !password) {
            this.setAuthMessage('请输入邮箱和密码。', 'error');
            return;
        }

        if (this.authMode === 'register') {
            const displayName = normalizeString(this.authNameInput.value);
            if (!displayName) {
                this.setAuthMessage('请填写昵称。', 'error');
                return;
            }
        }

        this.authSubmitBtn.disabled = true;

        try {
            if (this.authMode === 'login') {
                const { error } = await this.supabase.auth.signInWithPassword({ email, password });
                if (error) {
                    const message = normalizeString(error.message);
                    const unconfirmed = /email\s+not\s+confirmed/i.test(message) || /not\s+confirmed/i.test(message);
                    if (unconfirmed) {
                        this.setAuthMessage('邮箱未验证，请先检查邮箱验证邮件，或点击“重发验证邮件”。', 'error');
                        this.setResendConfirmVisible(true);
                    } else {
                        this.setResendConfirmVisible(false);
                        this.setAuthMessage(error.message, 'error');
                    }
                    return;
                }

                try {
                    localStorage.setItem(LAST_EMAIL_STORAGE_KEY, email);
                } catch {}

                this.setAuthMessage('登录成功', 'success');
                this.showToast('欢迎回来', 'success');
                this.closeAuthModal();
                return;
            }

            const displayName = normalizeString(this.authNameInput.value);
            const emailRedirectTo = window.location.origin + window.location.pathname;

            const { data, error } = await this.supabase.auth.signUp({
                email,
                password,
                options: {
                    data: { display_name: displayName },
                    emailRedirectTo
                }
            });

            if (error) {
                this.setAuthMessage(error.message, 'error');
                return;
            }

            try {
                localStorage.setItem(LAST_EMAIL_STORAGE_KEY, email);
            } catch {}

            if (data?.session) {
                this.setAuthMessage('注册并登录成功', 'success');
                this.showToast('欢迎加入', 'success');
                this.closeAuthModal();
                return;
            }

            this.setAuthMessage('注册成功！如果开启了邮箱验证，请到邮箱完成确认后再登录。', 'success');
            this.setResendConfirmVisible(true);
            this.showToast('注册成功', 'success');
        } finally {
            this.authSubmitBtn.disabled = false;
        }
    }

    async signOut() {
        await this.supabase.auth.signOut();
        this.showToast('已退出', 'info');
    }

    async updateDisplayName() {
        if (!this.user) return;

        const current = getDisplayNameFromUser(this.user);
        const next = normalizeString(prompt('设置昵称（用于显示）', current));
        if (!next) return;

        const { data, error } = await this.supabase.auth.updateUser({
            data: {
                ...this.user.user_metadata,
                display_name: next
            }
        });

        if (error) {
            this.showToast(error.message, 'error');
            return;
        }

        this.user = data.user;
        this.userName.textContent = getDisplayNameFromUser(this.user);
        await this.syncProfile();
        this.showToast('昵称已更新', 'success');
    }


    async syncProfile() {
        if (!this.user) return;
        if (!isSupabaseConfigured()) return;

        const displayName = getDisplayNameFromUser(this.user);

        try {
            const { error } = await this.supabase
                .from('profiles')
                .upsert({ id: this.user.id, display_name: displayName }, { onConflict: 'id' });

            if (error) {
                console.warn('profiles upsert failed', error);
            }
        } catch (err) {
            console.warn('profiles upsert failed', err);
        }
    }

    async attachAuthorsToNotes(notes) {
        if (!Array.isArray(notes) || notes.length === 0) return;
        if (!isSupabaseConfigured()) return;

        const ownerIds = Array.from(new Set(notes.map((n) => n?.owner_id).filter(Boolean)));
        if (ownerIds.length === 0) return;

        try {
            const { data, error } = await this.supabase.from('profiles').select('id, display_name').in('id', ownerIds);

            if (error) {
                console.warn('profiles select failed', error);
                return;
            }

            const byId = new Map();
            (data || []).forEach((profile) => {
                byId.set(profile.id, normalizeString(profile.display_name));
            });

            notes.forEach((note) => {
                const name = byId.get(note.owner_id);
                note.author_display_name = name || '';
            });
        } catch (err) {
            console.warn('profiles select failed', err);
        }
    }


    getAnonPresenceKey() {
        const storageKey = 'inspire-notes:anon-presence-key';

        try {
            const existing = normalizeString(localStorage.getItem(storageKey));
            if (existing) return existing;

            const next =
                typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
                    ? crypto.randomUUID()
                    : `${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;

            localStorage.setItem(storageKey, next);
            return next;
        } catch {
            return `${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
        }
    }

    getPresenceKey() {
        if (this.user) return `user:${this.user.id}`;
        return `anon:${this.getAnonPresenceKey()}`;
    }

    updateOnlineIndicator(count) {
        if (!this.onlineIndicator) return;

        const value = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
        this.onlineIndicator.textContent = `在线：${value}`;
    }

    async initPresence() {
        if (!this.onlineIndicator) return;

        if (!isSupabaseConfigured()) {
            this.updateOnlineIndicator(0);
            return;
        }

        const key = this.getPresenceKey();

        if (this.presenceKey === key && this.onlineChannel) {
            const state = this.onlineChannel.presenceState();
            this.updateOnlineIndicator(Object.keys(state).length);
            return;
        }

        this.presenceKey = key;

        if (this.onlineChannel) {
            try {
                await this.onlineChannel.unsubscribe();
            } catch {}
            this.onlineChannel = null;
        }

        const channel = this.supabase.channel('online-users', {
            config: {
                presence: { key }
            }
        });

        const update = () => {
            const state = channel.presenceState();
            this.updateOnlineIndicator(Object.keys(state).length);
        };

        channel.on('presence', { event: 'sync' }, update);
        channel.on('presence', { event: 'join' }, update);
        channel.on('presence', { event: 'leave' }, update);

        channel.subscribe((status) => {
            if (status === 'SUBSCRIBED') {
                channel.track({ online_at: new Date().toISOString() });
            }
        });

        this.onlineChannel = channel;
        update();
    }

    setLoginIndicatorLoading() {
        if (!this.loginIndicator) return;
        this.loginIndicator.textContent = `登录信息获取中...`;
    }

    renderLoginIndicator(info) {
        if (!this.loginIndicator) return;

        const ip = normalizeString(info?.ip) || '-';
        const location = normalizeString(info?.location) || '-';
        this.loginIndicator.textContent = `IP: ${ip} · 地点: ${location}`;
    }

    async loadLatestLoginInfo() {
        if (!this.user) return;
        if (!isSupabaseConfigured()) return;

        try {
            const { data, error } = await this.supabase
                .from('login_history')
                .select('ip, location, created_at')
                .order('created_at', { ascending: false })
                .limit(1);

            if (error) {
                console.warn('login_history select failed', error);
                return;
            }

            const row = Array.isArray(data) && data.length ? data[0] : null;
            this.renderLoginIndicator(row);
        } catch (err) {
            console.warn('login_history select failed', err);
        }
    }

    async recordLoginHistory() {
        if (!this.user) return;
        if (!isSupabaseConfigured()) return;

        this.setLoginIndicatorLoading();

        const { ip, location } = await fetchIpLocation();
        const payload = {
            user_id: this.user.id,
            ip: ip || null,
            location: location || null,
            user_agent: normalizeString(navigator.userAgent)
        };

        try {
            const { data, error } = await this.supabase
                .from('login_history')
                .insert([payload])
                .select('ip, location, created_at')
                .single();

            if (error) {
                console.warn('login_history insert failed', error);
                this.renderLoginIndicator({ ip, location });
                return;
            }

            this.renderLoginIndicator(data || { ip, location });
        } catch (err) {
            console.warn('login_history insert failed', err);
            this.renderLoginIndicator({ ip, location });
        }
    }

    openLoginHistoryModal() {
        if (!this.user) {
            this.openAuthModal('login');
            this.showToast(`请先登录后再查看记录`, 'info');
            return;
        }

        if (!this.loginHistoryModal) return;

        this.loginHistoryModal.classList.remove('hidden');
        this.loadLoginHistory();
    }

    closeLoginHistoryModal() {
        this.loginHistoryModal?.classList.add('hidden');
    }

    async loadLoginHistory() {
        if (!this.user) return;
        if (!this.loginHistoryList || !this.loginHistoryEmpty) return;
        if (!isSupabaseConfigured()) return;

        this.loginHistoryList.innerHTML = '';
        this.loginHistoryEmpty.classList.add('hidden');

        try {
            const { data, error } = await this.supabase
                .from('login_history')
                .select('id, ip, location, created_at, user_agent')
                .order('created_at', { ascending: false })
                .limit(50);

            if (error) {
                console.warn('login_history list failed', error);
                this.showToast(error.message, 'error');
                return;
            }

            const rows = Array.isArray(data) ? data : [];
            if (rows.length === 0) {
                this.loginHistoryEmpty.classList.remove('hidden');
                return;
            }

            rows.forEach((row) => {
                const item = document.createElement('div');
                item.className = 'login-history-item';

                const ip = escapeHtml(normalizeString(row.ip) || '-');
                const location = escapeHtml(normalizeString(row.location) || '-');
                const time = escapeHtml(formatDateTime(row.created_at));
                const ua = escapeHtml(normalizeString(row.user_agent));

                item.innerHTML = `
                    <div class="login-history-main">
                        <div class="login-history-ip">${ip}</div>
                        <div class="login-history-location" title="${ua}">${location}</div>
                    </div>
                    <div class="login-history-time">${time}</div>
                `;

                this.loginHistoryList.appendChild(item);
            });
        } catch (err) {
            console.warn('login_history list failed', err);
        }
    }

    async refresh() {
        if (!isSupabaseConfigured()) {
            this.notes = [];
            this.render();
            if (!this.hasWarnedConfig) {
                this.hasWarnedConfig = true;
                this.showToast('未配置数据库：请填写 scripts/config.js，并在 Supabase 执行 supabase/schema.sql', 'error');
            }
            return;
        }

        await this.fetchNotes();
        this.render();
    }

    async fetchNotes() {
        const isMy = this.viewMode === 'my';

        if (isMy && !this.user) {
            this.notes = [];
            return;
        }

        let query = this.supabase.from('notes').select('*');

        if (isMy) query = query.eq('owner_id', this.user.id);
        else query = query.eq('is_public', true);

        // pinned 只对“我的”有意义：作为第一排序
        if (isMy) query = query.order('pinned', { ascending: false });

        const sortMode = this.sortMode;
        if (sortMode === 'created_asc') query = query.order('created_at', { ascending: true });
        else if (sortMode === 'created_desc') query = query.order('created_at', { ascending: false });
        else if (sortMode === 'title_asc') query = query.order('title', { ascending: true });
        else query = query.order('updated_at', { ascending: false });

        query = query.limit(200);

        const { data, error } = await query;

        if (error) {
            console.error(error);
            this.showToast(error.message, 'error');
            this.notes = [];
            return;
        }

        this.notes = Array.isArray(data) ? data : [];

        if (!isMy) {
            await this.attachAuthorsToNotes(this.notes);
        }
    }

    getVisibleNotes() {
        const query = normalizeString(this.searchQuery).toLowerCase();
        const hasQuery = Boolean(query);

        let list = [...this.notes];

        if (hasQuery) {
            list = list.filter((note) => {
                const haystack = [note.title, note.content, ...(note.tags || [])]
                    .map((v) => normalizeString(v).toLowerCase())
                    .join('\n');
                return haystack.includes(query);
            });
        }

        // pinned 仅对我的视图生效（兜底）
        if (this.viewMode === 'my') {
            list.sort((a, b) => {
                if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
                const aUpdated = Date.parse(a.updated_at || a.created_at || 0);
                const bUpdated = Date.parse(b.updated_at || b.created_at || 0);
                return bUpdated - aUpdated;
            });
        }

        return { list, hasQuery };
    }

    renderEmpty(templateEl) {
        this.grid.innerHTML = '';
        const node = templateEl?.content?.cloneNode(true);
        if (node) this.grid.appendChild(node);
    }

    render() {
        this.clearSearchBtn.style.opacity = this.searchInput.value ? '1' : '0';
        this.clearSearchBtn.style.pointerEvents = this.searchInput.value ? 'auto' : 'none';

        const total = this.notes.length;
        const { list, hasQuery } = this.getVisibleNotes();

        if (!hasQuery) {
            this.noteCount.textContent = total === 0 ? '' : `共 ${total} 条`;
        } else {
            this.noteCount.textContent = `显示 ${list.length} / ${total}`;
        }

        if (total === 0) {
            this.renderEmpty(this.emptyStateTemplate);
            return;
        }

        if (list.length === 0) {
            this.renderEmpty(this.noResultsTemplate);
            return;
        }

        this.grid.innerHTML = '';

        list.forEach((note) => {
            const owned = Boolean(this.user && note.owner_id === this.user.id);

            const card = document.createElement('div');
            card.className = 'note-card';
            card.dataset.id = note.id;

            const title = normalizeString(note.title);
            const titleText = title || '无标题';

            const contentHtml = note.content
                ? `<div class="note-content">${escapeHtml(note.content)}</div>`
                : '';

            const imageHtml = note.image
                ? `<img src="${note.image}" class="note-image" alt="笔记图片">`
                : '';

            const tagsHtml = Array.isArray(note.tags) && note.tags.length
                ? `<div class="note-tags">${note.tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('')}</div>`
                : '';

            const pinIcon = owned && note.pinned ? '<span class="pin-indicator" aria-label="置顶">&#x1F4CC;</span>' : '';
            const publicBadge = note.is_public ? '<span class="pill" title="公开">公开</span>' : '';

            const authorName = normalizeString(note.author_display_name);
            const authorHtml =
                this.viewMode === 'public'
                    ? `<span class="note-author" title="\u4f5c\u8005">\u4f5c\u8005\uff1a${escapeHtml(authorName || '\u7528\u6237')}</span>`
                    : '';

            const actionsHtml = owned
                ? `<div class="note-actions">
                        <button class="pin-btn" type="button" aria-label="置顶/取消置顶" title="置顶/取消置顶">&#x1F4CC;</button>
                        <button class="delete-btn" type="button" aria-label="删除" title="删除">&times;</button>
                   </div>`
                : `<div class="note-actions"></div>`;

            card.innerHTML = `
                <div class="note-header">
                    <div class="note-meta">
                        <div class="note-title">${escapeHtml(titleText)} ${pinIcon}</div>
                        <div class="note-sub">
                            ${publicBadge}
                            <span class="note-date">${escapeHtml(formatDateTime(note.updated_at || note.created_at))}</span>
                            ${authorHtml}
                        </div>
                    </div>
                    ${actionsHtml}
                </div>
                ${contentHtml}
                ${imageHtml}
                ${tagsHtml}
                <div class="note-tag" style="background: ${escapeHtml(note.color || DEFAULT_COLOR)}"></div>
            `;

            const cardImage = card.querySelector('.note-image');
            cardImage?.addEventListener('click', (e) => {
                e.stopPropagation();
                this.openImageViewer(note.image);
            });

            if (owned) {
                const deleteBtn = card.querySelector('.delete-btn');
                deleteBtn?.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const ok = confirm('确定要删除这条笔记吗？');
                    if (!ok) return;
                    this.deleteNoteById(note.id);
                });

                const pinBtn = card.querySelector('.pin-btn');
                pinBtn?.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.togglePinned(note);
                });
            }

            card.addEventListener('click', () => this.openNoteModal(note));
            this.grid.appendChild(card);
        });
    }

    setColor(color) {
        this.selectedColor = color;
        this.colorButtons.forEach((btn) => {
            btn.classList.toggle('selected', btn.dataset.color === color);
        });
    }

    setImage(dataUrl) {
        this.currentImage = dataUrl;
        this.previewImg.src = dataUrl;
        this.previewContainer.classList.remove('hidden');
        this.uploadPlaceholder.classList.add('hidden');
    }

    clearImage() {
        this.currentImage = null;
        this.fileInput.value = '';
        this.previewContainer.classList.add('hidden');
        this.uploadPlaceholder.classList.remove('hidden');
        this.previewImg.src = '';
    }

    async handleImageUpload(file) {
        if (!file.type.startsWith('image/')) {
            this.showToast('请选择图片文件', 'error');
            return;
        }

        this.showToast('正在处理图片...', 'info');

        try {
            const compressed = await compressImageFileToDataUrl(file);
            this.setImage(compressed);
            this.showToast('图片已添加', 'success');
        } catch (err) {
            console.error(err);
            this.showToast('图片处理失败', 'error');
        }
    }

    isNoteModalReadOnly() {
        if (!this.editingNote) return false;
        if (!this.user) return true;
        return this.editingNote.owner_id !== this.user.id;
    }

    setNoteModalReadOnly(readOnly) {
        const disable = Boolean(readOnly);

        const textFields = [this.titleInput, this.noteInput, this.tagsInput];
        textFields.forEach((el) => {
            if (!el) return;
            el.readOnly = disable;
            el.disabled = false;
        });

        [this.pinnedInput, this.publicInput, this.fileInput].forEach((el) => {
            if (!el) return;
            el.disabled = disable;
        });

        this.uploadArea.classList.toggle('disabled', disable);
        this.colorButtons.forEach((btn) => btn.classList.toggle('disabled', disable));

        if (disable) {
            this.saveBtn.classList.add('hidden');
            this.deleteBtn.classList.add('hidden');

            this.modalBadge.textContent = '只读';
            this.modalBadge.classList.remove('hidden');
        } else {
            this.saveBtn.classList.remove('hidden');
            this.modalBadge.classList.add('hidden');
        }
    }

    openNoteModal(note) {
        const owned = Boolean(note && this.user && note.owner_id === this.user.id);

        this.editingNote = note;

        if (!note) {
            this.modalTitle.textContent = '新建笔记';
            this.modalBadge.classList.add('hidden');

            this.deleteBtn.classList.add('hidden');

            this.titleInput.value = '';
            this.noteInput.value = '';
            this.tagsInput.value = '';
            this.pinnedInput.checked = false;
            this.publicInput.checked = false;
            this.setColor(DEFAULT_COLOR);
            this.clearImage();

            this.setNoteModalReadOnly(false);
        } else {
            this.modalTitle.textContent = owned ? '编辑笔记' : '查看笔记';

            this.titleInput.value = note.title ?? '';
            this.noteInput.value = note.content ?? '';
            this.tagsInput.value = Array.isArray(note.tags) ? note.tags.join(', ') : '';
            this.pinnedInput.checked = Boolean(note.pinned);
            this.publicInput.checked = Boolean(note.is_public);
            this.setColor(note.color || DEFAULT_COLOR);

            if (note.image) this.setImage(note.image);
            else this.clearImage();

            if (owned) {
                this.deleteBtn.classList.remove('hidden');
                this.setNoteModalReadOnly(false);
            } else {
                this.setNoteModalReadOnly(true);
            }
        }

        this.modal.classList.remove('hidden');
        setTimeout(() => this.titleInput.focus(), 0);
    }

    closeNoteModal() {
        this.modal.classList.add('hidden');
        this.editingNote = null;

        this.modalBadge.classList.add('hidden');

        this.titleInput.value = '';
        this.noteInput.value = '';
        this.tagsInput.value = '';
        this.pinnedInput.checked = false;
        this.publicInput.checked = false;
        this.setColor(DEFAULT_COLOR);
        this.clearImage();

        this.setNoteModalReadOnly(false);
        this.deleteBtn.classList.add('hidden');
    }

    applyViewerTransform() {
        if (!this.viewerImage) return;

        this.viewerImage.style.transform = `translate(${this.viewerTranslateX}px, ${this.viewerTranslateY}px) scale(${this.viewerScale})`;

        if (this.zoomResetBtn) {
            this.zoomResetBtn.textContent = `${Math.round(this.viewerScale * 100)}%`;
        }

        if (this.zoomOutBtn) {
            this.zoomOutBtn.disabled = this.viewerScale <= VIEWER_MIN_SCALE + 0.001;
        }

        if (this.zoomInBtn) {
            this.zoomInBtn.disabled = this.viewerScale >= VIEWER_MAX_SCALE - 0.001;
        }

        if (this.imageViewer) {
            this.imageViewer.classList.toggle('image-viewer-zoomed', this.viewerScale > VIEWER_MIN_SCALE + 0.001);
        }
    }

    setViewerDragging(active) {
        if (!this.imageViewer) return;
        this.imageViewer.classList.toggle('image-viewer-dragging', active);
    }

    clearViewerGestures() {
        this.viewerPointers.clear();
        this.viewerPan.active = false;
        this.viewerPan.pointerId = null;
        this.viewerPinch.active = false;
        this.setViewerDragging(false);
    }

    setViewerScale(nextScale, options = {}) {
        const keepTranslate = Boolean(options.keepTranslate);
        const clamped = clamp(nextScale, VIEWER_MIN_SCALE, VIEWER_MAX_SCALE);

        const wasZoomed = this.viewerScale > VIEWER_MIN_SCALE + 0.001;
        const willBeZoomed = clamped > VIEWER_MIN_SCALE + 0.001;

        this.viewerScale = clamped;

        if (!willBeZoomed) {
            this.viewerTranslateX = 0;
            this.viewerTranslateY = 0;
            this.setViewerDragging(false);
        } else if (!keepTranslate && !wasZoomed) {
            this.viewerTranslateX = 0;
            this.viewerTranslateY = 0;
        }

        this.applyViewerTransform();
    }

    zoomViewerIn() {
        this.setViewerScale(this.viewerScale * VIEWER_ZOOM_STEP, { keepTranslate: true });
    }

    zoomViewerOut() {
        this.setViewerScale(this.viewerScale / VIEWER_ZOOM_STEP, { keepTranslate: true });
    }

    resetViewerZoom() {
        this.viewerScale = VIEWER_MIN_SCALE;
        this.viewerTranslateX = 0;
        this.viewerTranslateY = 0;
        this.applyViewerTransform();
        this.setViewerDragging(false);
    }

    toggleViewerZoom() {
        if (this.viewerScale <= VIEWER_MIN_SCALE + 0.001) {
            this.setViewerScale(2, { keepTranslate: false });
        } else {
            this.resetViewerZoom();
        }
    }

    onViewerPointerDown(e) {
        if (!this.viewerImage) return;
        if (!this.imageViewer || this.imageViewer.classList.contains('hidden')) return;

        this.viewerImage.setPointerCapture(e.pointerId);
        this.viewerPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (this.viewerPointers.size === 2) {
            this.viewerPinch.active = true;
            this.viewerPinch.startDistance = this.getViewerPointerDistance();
            this.viewerPinch.startScale = this.viewerScale;
            this.viewerPan.active = false;
            this.viewerPan.pointerId = null;
            this.setViewerDragging(false);
            return;
        }

        if (this.viewerPointers.size === 1 && this.viewerScale > VIEWER_MIN_SCALE + 0.001) {
            this.viewerPan.active = true;
            this.viewerPan.pointerId = e.pointerId;
            this.viewerPan.startX = e.clientX;
            this.viewerPan.startY = e.clientY;
            this.viewerPan.startTx = this.viewerTranslateX;
            this.viewerPan.startTy = this.viewerTranslateY;
            this.setViewerDragging(true);
        }
    }

    onViewerPointerMove(e) {
        if (!this.viewerPointers.has(e.pointerId)) return;
        this.viewerPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (this.viewerPointers.size === 2 && this.viewerPinch.active) {
            e.preventDefault();
            const dist = this.getViewerPointerDistance();
            if (this.viewerPinch.startDistance > 0) {
                const nextScale = this.viewerPinch.startScale * (dist / this.viewerPinch.startDistance);
                this.setViewerScale(nextScale, { keepTranslate: true });
            }
            return;
        }

        if (
            this.viewerPan.active &&
            this.viewerPan.pointerId === e.pointerId &&
            this.viewerScale > VIEWER_MIN_SCALE + 0.001
        ) {
            e.preventDefault();
            const dx = e.clientX - this.viewerPan.startX;
            const dy = e.clientY - this.viewerPan.startY;
            this.viewerTranslateX = this.viewerPan.startTx + dx;
            this.viewerTranslateY = this.viewerPan.startTy + dy;
            this.applyViewerTransform();
        }
    }

    onViewerPointerUp(e) {
        if (!this.viewerPointers.has(e.pointerId)) return;

        this.viewerPointers.delete(e.pointerId);

        try {
            this.viewerImage?.releasePointerCapture(e.pointerId);
        } catch {}

        if (this.viewerPointers.size < 2) {
            this.viewerPinch.active = false;
        }

        if (this.viewerPan.pointerId === e.pointerId) {
            this.viewerPan.active = false;
            this.viewerPan.pointerId = null;
            this.setViewerDragging(false);
        }

        if (this.viewerPointers.size === 1 && this.viewerScale > VIEWER_MIN_SCALE + 0.001) {
            const [pointerId, point] = this.viewerPointers.entries().next().value;
            this.viewerPan.active = true;
            this.viewerPan.pointerId = pointerId;
            this.viewerPan.startX = point.x;
            this.viewerPan.startY = point.y;
            this.viewerPan.startTx = this.viewerTranslateX;
            this.viewerPan.startTy = this.viewerTranslateY;
            this.setViewerDragging(true);
        }
    }

    getViewerPointerDistance() {
        if (this.viewerPointers.size !== 2) return 0;
        const points = Array.from(this.viewerPointers.values());
        const a = points[0];
        const b = points[1];
        return Math.hypot(a.x - b.x, a.y - b.y);
    }

    openImageViewer(src) {
        const url = normalizeString(src);
        if (!url) return;
        if (!this.imageViewer || !this.viewerImage) return;

        this.viewerImage.src = url;
        this.resetViewerZoom();
        this.clearViewerGestures();

        this.bodyOverflowBeforeViewer = document.body.style.overflow;
        document.body.style.overflow = 'hidden';

        this.imageViewer.classList.remove('hidden');
    }

    closeImageViewer() {
        if (!this.imageViewer || !this.viewerImage) return;

        this.imageViewer.classList.add('hidden');
        this.viewerImage.src = '';

        this.resetViewerZoom();
        this.clearViewerGestures();

        document.body.style.overflow = this.bodyOverflowBeforeViewer || '';
        this.bodyOverflowBeforeViewer = '';
    }

    async saveFromModal() {
        if (!this.user) {
            this.openAuthModal('login');
            this.showToast('请先登录后再保存', 'info');
            return;
        }

        if (this.isNoteModalReadOnly()) {
            this.showToast('这是只读内容', 'info');
            return;
        }

        const title = normalizeString(this.titleInput.value);
        const content = normalizeString(this.noteInput.value);
        const tags = parseTags(this.tagsInput.value);

        const pinned = Boolean(this.pinnedInput.checked);
        const isPublic = Boolean(this.publicInput.checked);

        if (!title && !content && !this.currentImage) {
            this.showToast('请输入标题/内容，或上传一张图片', 'error');
            return;
        }

        const payload = {
            owner_id: this.user.id,
            title,
            content,
            tags,
            pinned,
            is_public: isPublic,
            color: this.selectedColor,
            image: this.currentImage
        };

        this.saveBtn.disabled = true;

        try {
            if (this.editingNote) {
                const { error } = await this.supabase
                    .from('notes')
                    .update(payload)
                    .eq('id', this.editingNote.id);

                if (error) {
                    console.error(error);
                    this.showToast(error.message, 'error');
                    return;
                }

                this.showToast('已保存', 'success');
                this.closeNoteModal();
                await this.refresh();
                return;
            }

            const { error } = await this.supabase.from('notes').insert([payload]);

            if (error) {
                console.error(error);
                this.showToast(error.message, 'error');
                return;
            }

            this.showToast('已创建', 'success');
            this.closeNoteModal();
            await this.refresh();
        } finally {
            this.saveBtn.disabled = false;
        }
    }

    async deleteCurrentNote() {
        if (!this.user || !this.editingNote) return;

        if (this.editingNote.owner_id !== this.user.id) {
            this.showToast('无权限删除', 'error');
            return;
        }

        const ok = confirm('确定要删除这条笔记吗？');
        if (!ok) return;

        await this.deleteNoteById(this.editingNote.id);
        this.closeNoteModal();
    }

    async deleteNoteById(id) {
        const { error } = await this.supabase.from('notes').delete().eq('id', id);
        if (error) {
            console.error(error);
            this.showToast(error.message, 'error');
            return;
        }

        this.showToast('已删除', 'success');
        await this.refresh();
    }

    async togglePinned(note) {
        if (!this.user || note.owner_id !== this.user.id) return;

        const { error } = await this.supabase
            .from('notes')
            .update({ pinned: !note.pinned })
            .eq('id', note.id);

        if (error) {
            console.error(error);
            this.showToast(error.message, 'error');
            return;
        }

        await this.refresh();
    }

    async clearAll() {
        if (!this.user) {
            this.openAuthModal('login');
            return;
        }

        const ok = confirm('确定要清空你的全部笔记吗？此操作不可撤销，建议先导出备份。');
        if (!ok) return;

        const { error } = await this.supabase
            .from('notes')
            .delete()
            .eq('owner_id', this.user.id);

        if (error) {
            console.error(error);
            this.showToast(error.message, 'error');
            return;
        }

        this.searchQuery = '';
        this.searchInput.value = '';

        this.showToast('已清空', 'success');
        await this.refresh();
    }

    async exportNotes() {
        if (!this.user) {
            this.openAuthModal('login');
            return;
        }

        const { data, error } = await this.supabase
            .from('notes')
            .select('*')
            .eq('owner_id', this.user.id)
            .order('updated_at', { ascending: false })
            .limit(2000);

        if (error) {
            console.error(error);
            this.showToast(error.message, 'error');
            return;
        }

        const payload = {
            exportedAt: new Date().toISOString(),
            notes: data || []
        };

        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);

        const a = document.createElement('a');
        const date = new Date().toISOString().slice(0, 10);
        a.href = url;
        a.download = `inspiration-notes-${date}.json`;

        document.body.appendChild(a);
        a.click();
        a.remove();

        URL.revokeObjectURL(url);
        this.showToast('已导出', 'success');
    }

    async importNotesFromFile(file) {
        if (!this.user) {
            this.openAuthModal('login');
            return;
        }

        let raw;
        try {
            raw = await readFileAsText(file);
        } catch (err) {
            console.error(err);
            this.showToast('读取文件失败', 'error');
            return;
        }

        const parsed = safeJsonParse(raw);
        if (!parsed) {
            this.showToast('JSON 格式不正确', 'error');
            return;
        }

        const notes = Array.isArray(parsed)
            ? parsed
            : Array.isArray(parsed.notes)
                ? parsed.notes
                : [];

        if (notes.length === 0) {
            this.showToast('没有可导入的笔记', 'info');
            return;
        }

        const replace = confirm('导入方式：确定=覆盖当前笔记；取消=合并到当前笔记。');

        if (replace) {
            const ok = confirm('即将删除你当前的全部笔记并导入新数据，确定继续吗？');
            if (!ok) return;

            const { error: delErr } = await this.supabase
                .from('notes')
                .delete()
                .eq('owner_id', this.user.id);

            if (delErr) {
                console.error(delErr);
                this.showToast(delErr.message, 'error');
                return;
            }
        }

        const toInsert = notes
            .map((n) => {
                if (!n || typeof n !== 'object') return null;

                const rawTags = n.tags;
                const tags = Array.isArray(rawTags)
                    ? uniqueStrings(rawTags).slice(0, MAX_TAGS)
                    : typeof rawTags === 'string'
                        ? parseTags(rawTags)
                        : [];

                return {
                    owner_id: this.user.id,
                    title: normalizeString(n.title),
                    content: normalizeString(n.content ?? n.text ?? ''),
                    tags,
                    pinned: Boolean(n.pinned),
                    color: normalizeString(n.color) || DEFAULT_COLOR,
                    image: typeof n.image === 'string' ? n.image : null,
                    is_public: Boolean(n.is_public ?? n.isPublic)
                };
            })
            .filter(Boolean);

        const chunkSize = 200;
        for (let i = 0; i < toInsert.length; i += chunkSize) {
            const chunk = toInsert.slice(i, i + chunkSize);
            const { error } = await this.supabase.from('notes').insert(chunk);
            if (error) {
                console.error(error);
                this.showToast(error.message, 'error');
                return;
            }
        }

        this.showToast('导入成功', 'success');
        await this.refresh();
    }

    showToast(message, type = 'info') {
        if (!this.toastContainer) return;

        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;
        toast.textContent = message;

        this.toastContainer.appendChild(toast);

        setTimeout(() => toast.classList.add('show'), 20);

        const ttl = type === 'error' ? 3800 : 2200;
        setTimeout(() => {
            toast.classList.remove('show');
            setTimeout(() => toast.remove(), 250);
        }, ttl);
    }
}

function main() {
    if (!isSupabaseConfigured()) {
        console.warn('Supabase 未配置：请填写 scripts/config.js');
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    new NotesApp(supabase);
}

document.addEventListener('DOMContentLoaded', main);
