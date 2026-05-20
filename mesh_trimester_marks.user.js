// ==UserScript==
// @name         МЭШ — Триместровые и годовые отметки
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  Автоматический расчёт и выставление триместровых, годовых отметок и промежуточной аттестации на основе среднего балла
// @author       You
// @match        https://school.mos.ru/*
// @grant        GM_addStyle
// @run-at       document-end
// ==/UserScript==

(function () {
    'use strict';

    function getStorageItem(key) {
        try { return localStorage.getItem(key); } catch (e) { return null; }
    }

    function setStorageItem(key, val) {
        try { localStorage.setItem(key, val); } catch (e) {}
    }

    function removeStorageItem(key) {
        try { localStorage.removeItem(key); } catch (e) {}
    }

    let authState = {
        token: getStorageItem('mss_fm_captured_token') || null,
        profileId: getStorageItem('mss_fm_captured_profile_id') || null
    };

    (function interceptNetwork() {
        const originalFetch = window.fetch;
        window.fetch = function (resource, options) {
            try {
                let headersObj = null;
                if (resource && resource instanceof Request) {
                    headersObj = resource.headers;
                } else if (options && options.headers) {
                    headersObj = options.headers;
                }
                if (headersObj) {
                    let auth = null;
                    let prof = null;
                    if (typeof Headers !== 'undefined' && headersObj instanceof Headers) {
                        auth = headersObj.get('Authorization');
                        prof = headersObj.get('Profile-Id');
                    } else if (typeof headersObj === 'object') {
                        for (const key in headersObj) {
                            if (key.toLowerCase() === 'authorization') auth = headersObj[key];
                            if (key.toLowerCase() === 'profile-id') prof = headersObj[key];
                        }
                    }
                    if (auth && typeof auth === 'string' && auth.startsWith('Bearer ')) {
                        const t = auth.substring(7);
                        if (t !== authState.token) {
                            authState.token = t;
                            setStorageItem('mss_fm_captured_token', t);
                        }
                    }
                    if (prof) {
                        const p = String(prof);
                        if (p !== authState.profileId) {
                            authState.profileId = p;
                            setStorageItem('mss_fm_captured_profile_id', p);
                        }
                    }
                }
            } catch (e) {}
            return originalFetch.apply(this, arguments);
        };

        const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
        XMLHttpRequest.prototype.setRequestHeader = function (header, value) {
            try {
                if (header && typeof header === 'string' && value && typeof value === 'string') {
                    if (header.toLowerCase() === 'authorization' && value.startsWith('Bearer ')) {
                        const t = value.substring(7);
                        if (t !== authState.token) {
                            authState.token = t;
                            setStorageItem('mss_fm_captured_token', t);
                        }
                    }
                    if (header.toLowerCase() === 'profile-id') {
                        const p = String(value);
                        if (p !== authState.profileId) {
                            authState.profileId = p;
                            setStorageItem('mss_fm_captured_profile_id', p);
                        }
                    }
                }
            } catch (e) {}
            return originalSetRequestHeader.apply(this, arguments);
        };
    })();

    const CONFIG = {
        apiBase: 'https://school.mos.ru',
        academicYearId: 13,
        gradeThresholds: [
            { min: 4.5, grade: 5, label: 'Отлично' },
            { min: 3.5, grade: 4, label: 'Хорошо' },
            { min: 2.5, grade: 3, label: 'Удовлетворительно' },
            { min: 0, grade: 2, label: 'Неудовлетворительно' },
        ],
        minMarks: {
            2: 5,
            1: 3,
            default: 3,
        },
        // Endpoint and payload format for setting final marks
        // ⚠️ ЕСЛИ ВЫСТАВЛЕНИЕ НЕ РАБОТАЕТ: открой F12 → Network,
        // поставь триместровую отметку вручную в журнале,
        // посмотри какой endpoint и body, и пропиши их ниже.
        finalMarksEndpoint: '/api/ej/core/teacher/v1/final_marks',
        finalMarksPayload: {
            // Измени под реальный формат, если нужно
            method: 'POST',
            singleBody: function (studentId, subjectId, value, periodId) {
                return {
                    student_profile_id: studentId,
                    subject_id: subjectId,
                    academic_year_id: CONFIG.academicYearId,
                    period_id: periodId || CONFIG.academicYearId,
                    value: value,
                };
            },
        },
        // Альтернативные endpoint'ы для перебора при ошибке
        fallbackEndpoints: [
            '/api/ej/core/teacher/v1/marks',
        ],
    };

    const TRIMESTER_DATES = {
        '1': { start: '01.09.2025', end: '30.11.2025', label: '1 триместр' },
        '2': { start: '01.12.2025', end: '28.02.2026', label: '2 триместр' },
        '3': { start: '01.03.2026', end: '31.05.2026', label: '3 триместр' },
        'year': { start: '01.09.2025', end: '31.08.2026', label: 'Весь год' },
    };

    function autoDetectTrimester() {
        const date = new Date();
        const month = date.getMonth() + 1;
        if (month >= 9 && month <= 11) return '1';
        if (month === 12 || month === 1 || month === 2) return '2';
        if (month >= 3 && month <= 5) return '3';
        return '3';
    }

    let state = {
        groups: [],
        scheduleItems: [],
        selectedGroupId: null,
        students: [],
        trimester: autoDetectTrimester(),
        submitting: false,
        logs: [],
        activeTab: 'main',
    };

    function scanStorageForCredentials() {
        try {
            if (authState.token && authState.profileId) return;
            for (let i = 0; i < localStorage.length; i++) {
                const val = localStorage.getItem(localStorage.key(i));
                if (val) {
                    if (val.startsWith('eyJ') || val.startsWith('Bearer eyJ')) {
                        authState.token = val.replace('Bearer ', '');
                    }
                    try {
                        const obj = JSON.parse(val);
                        const t = findJwtInObject(obj);
                        if (t) authState.token = t;
                        const p = findProfileIdInObject(obj);
                        if (p) authState.profileId = String(p);
                    } catch (e) {}
                }
            }
            for (let i = 0; i < sessionStorage.length; i++) {
                const val = sessionStorage.getItem(sessionStorage.key(i));
                if (val) {
                    if (val.startsWith('eyJ') || val.startsWith('Bearer eyJ')) {
                        authState.token = val.replace('Bearer ', '');
                    }
                    try {
                        const obj = JSON.parse(val);
                        const t = findJwtInObject(obj);
                        if (t) authState.token = t;
                        const p = findProfileIdInObject(obj);
                        if (p) authState.profileId = String(p);
                    } catch (e) {}
                }
            }
            if (!authState.profileId) {
                for (let i = 0; i < localStorage.length; i++) {
                    const key = localStorage.key(i);
                    if (key && key.toLowerCase().includes('profile')) {
                        const val = localStorage.getItem(key);
                        if (val && !isNaN(val)) authState.profileId = val;
                    }
                }
            }
        } catch (e) {}
    }

    function findJwtInObject(obj) {
        if (!obj || typeof obj !== 'object') return null;
        for (const key in obj) {
            const val = obj[key];
            if (typeof val === 'string' && (val.startsWith('eyJ') || val.startsWith('Bearer eyJ'))) {
                return val.replace('Bearer ', '');
            }
            if (typeof val === 'object') {
                const res = findJwtInObject(val);
                if (res) return res;
            }
        }
        return null;
    }

    function findProfileIdInObject(obj) {
        if (!obj || typeof obj !== 'object') return null;
        for (const key in obj) {
            if (key.toLowerCase() === 'profileid' || key.toLowerCase() === 'profile_id') {
                if (obj[key] && !isNaN(obj[key])) return obj[key];
            }
            const val = obj[key];
            if (typeof val === 'object') {
                const res = findProfileIdInObject(val);
                if (res) return res;
            }
        }
        return null;
    }

    async function getProfileId() {
        if (authState.profileId) return authState.profileId;
        scanStorageForCredentials();
        if (authState.profileId) return authState.profileId;
        const m = window.location.pathname.match(/\/teacher\/(\d+)/);
        if (m) {
            authState.profileId = m[1];
            setStorageItem('mss_fm_captured_profile_id', m[1]);
            return m[1];
        }
        return null;
    }

    async function apiFetch(path, opts = {}) {
        scanStorageForCredentials();
        const url = path.startsWith('http') ? path : CONFIG.apiBase + path;
        const headers = {
            'Accept': 'application/json',
            'X-Mes-Subsystem': 'teacherweb',
            'Content-Type': 'application/json',
            ...opts.headers,
        };
        if (authState.token) {
            headers['Authorization'] = `Bearer ${authState.token}`;
        }
        if (authState.profileId) {
            headers['Profile-Id'] = String(authState.profileId);
        }
        const resp = await fetch(url, {
            credentials: 'include',
            headers,
            ...opts,
        });
        if (resp.status === 401) {
            throw new Error('Сессия истекла (401). Обновите страницу.');
        }
        if (!resp.ok) {
            const body = await resp.text().catch(() => '');
            throw new Error(`HTTP ${resp.status} для ${path}: ${body.slice(0, 200)}`);
        }
        return resp.json();
    }

    function extractGroupsFromSchedule(sched, profileId) {
        const items = Array.isArray(sched) ? sched : (sched && sched.items ? sched.items : []);
        const groups = {};

        // Check if schedule items have replacement metadata
        const hasReplacementData = items.some(item =>
            item.replaced !== undefined || item.replaced_teacher_id !== undefined
        );

        for (const item of items) {
            // Filter out replacement lessons (user was a substitute for another teacher)
            if (hasReplacementData) {
                if (item.replaced === true && item.replaced_teacher_id) {
                    // replaced_teacher_id = whom the user substituted for (the original teacher).
                    // If replaced_teacher_id !== profileId, user was subbing → skip.
                    if (String(item.replaced_teacher_id) !== String(profileId)) {
                        continue;
                    }
                }
            }

            const gid = item.group_id;
            if (gid && !groups[gid]) {
                groups[gid] = {
                    id: gid,
                    group_name: item.group_name || `Группа ${gid}`,
                    subject_id: item.subject_id,
                    subject_name: item.subject_name || '',
                    class_unit_id: item.class_unit_id,
                    periods_schedule_id: item.periods_schedule_id,
                };
            }
        }
        return Object.values(groups);
    }

    function getWeekKey(date) {
        const d = new Date(date);
        const yearStart = new Date(d.getFullYear(), 0, 1);
        const weekNum = Math.ceil((((d - yearStart) / 86400000) + yearStart.getDay() + 1) / 7);
        return `${d.getFullYear()}-W${String(weekNum).padStart(2, '0')}`;
    }

    function computeHoursPerWeek(scheduleItems, groupId) {
        const items = scheduleItems.filter(item => String(item.group_id) === String(groupId));
        if (items.length === 0) return 1;

        // Determine actual field names from first item
        const first = items[0];
        const dayField = ['day_of_week', 'week_day', 'day', 'weekday', 'class_day', 'weekDay'].find(f => first[f] !== undefined);
        const periodField = ['period_number', 'period', 'slot_number', 'slot', 'lesson_number', 'order', 'number'].find(f => first[f] !== undefined);

        // Method 1: day_of_week + period_number (recurring slots)
        if (dayField) {
            const slots = new Set();
            for (const item of items) {
                const day = item[dayField];
                const period = periodField ? item[periodField] : 0;
                if (day != null) slots.add(`${day}-${period}`);
            }
            if (slots.size > 0) return slots.size;
        }

        // Method 2: by actual date fields
        const dateField = ['date', 'lesson_date', 'start_date', 'event_date'].find(f => first[f] !== undefined);
        if (dateField) {
            // Count unique (weekday, period) combos
            const slots = new Set();
            for (const item of items) {
                if (item[dateField]) {
                    const d = new Date(item[dateField]);
                    if (!isNaN(d)) {
                        const period = periodField ? (item[periodField] || 0) : 0;
                        slots.add(`${d.getDay()}-${period}`);
                    }
                }
            }
            if (slots.size > 0) return slots.size;

            // Per-week average count
            const weeks = {};
            for (const item of items) {
                if (item[dateField]) {
                    const d = new Date(item[dateField]);
                    if (!isNaN(d)) {
                        const wk = getWeekKey(d);
                        weeks[wk] = (weeks[wk] || 0) + 1;
                    }
                }
            }
            const counts = Object.values(weeks);
            if (counts.length > 0) {
                return Math.max(Math.round(counts.reduce((a, b) => a + b, 0) / counts.length), 1);
            }
        }

        // Method 3: item count as proxy
        const count = items.length;
        if (count <= 6) return Math.max(count, 1);
        return 2;
    }

    function getMinRequiredMarks(hoursPerWeek) {
        return CONFIG.minMarks[hoursPerWeek] || CONFIG.minMarks.default;
    }

    function getGradeFromAverage(avg) {
        if (avg == null || isNaN(avg)) return null;
        for (const t of CONFIG.gradeThresholds) {
            if (avg >= t.min) return t.grade;
        }
        return 2;
    }

    function getGradeLabel(grade) {
        const map = { 5: 'Отлично', 4: 'Хорошо', 3: 'Удовлетворительно', 2: 'Неудовлетворительно' };
        return map[grade] || grade;
    }

    function autoSelectGroupFromUrl() {
        const m = window.location.pathname.match(/\/grade\/(\d+)/);
        return m ? m[1] : null;
    }

    function getStudentName(profile) {
        const lastFields = ['last_name', 'lastName', 'surname', 'family_name', 'second_name'];
        const firstFields = ['first_name', 'firstName', 'name', 'given_name'];
        const middleFields = ['middle_name', 'middleName', 'patronymic', 'patronymic_name', 'father_name'];

        const last = lastFields.find(f => profile[f] !== undefined && profile[f] !== null);
        const first = firstFields.find(f => profile[f] !== undefined && profile[f] !== null);
        const middle = middleFields.find(f => profile[f] !== undefined && profile[f] !== null);

        const parts = [
            last ? profile[last] : '',
            first ? profile[first] : '',
            middle ? profile[middle] : '',
        ].filter(Boolean);

        if (parts.length > 0) return parts.join(' ');
        if (profile.short_name) return profile.short_name;
        if (profile.user_name) return profile.user_name;
        return `ID ${profile.id}`;
    }

    async function fetchMyGroups() {
        const pid = await getProfileId();
        if (pid) {
            try {
                const sched = await apiFetch(`/api/ej/plan/teacher/v1/schedule_items?academic_year_id=${CONFIG.academicYearId}&teacher_id=${pid}&from=2025-09-01&to=2026-05-31&with_group_class_subject_info=true&page=1&per_page=2000`);
                state.scheduleItems = Array.isArray(sched) ? sched : (sched && sched.items ? sched.items : []);

                // Debug: log first schedule item fields
                if (state.scheduleItems.length > 0) {
                    console.log('[Итоговые отметки] Поля schedule items:', Object.keys(state.scheduleItems[0]));
                }

                const groups = extractGroupsFromSchedule(sched, pid);
                if (groups.length > 0) {
                    state.groups = groups;
                    // Auto-select group from URL
                    const urlGroupId = autoSelectGroupFromUrl();
                    if (urlGroupId && groups.some(g => String(g.id) === urlGroupId)) {
                        state.selectedGroupId = urlGroupId;
                    }
                    return groups;
                }
            } catch (e) {
                console.warn('Schedule fetch failed:', e);
            }
        }
        try {
            const data = await apiFetch(`/api/ej/plan/teacher/v1/groups?academic_year_id=${CONFIG.academicYearId}`);
            const groups = Array.isArray(data) ? data : (data.items || data.groups || []);
            state.groups = groups;
            return groups;
        } catch (e) {
            throw e;
        }
    }

    async function loadStudents(groupId) {
        const data = await apiFetch(`/api/ej/core/teacher/v1/student_profiles?academic_year_id=${CONFIG.academicYearId}&group_ids=${groupId}&with_final_marks=true&per_page=150&page=1`);
        return Array.isArray(data) ? data : (data.items || []);
    }

    async function loadMarks(groupId, dateStart, dateEnd) {
        const data = await apiFetch(`/api/ej/core/teacher/v1/marks?group_ids=${groupId}&created_at_from=${dateStart}&created_at_to=${dateEnd}&with_non_numeric_entries=true&per_page=3000&page=1`);
        return Array.isArray(data) ? data : (data.marks || data.items || []);
    }

    function computeAverages(marksData, studentIds) {
        const scores = {};
        for (const mark of marksData) {
            const sid = mark.student_profile_id || mark.student_id;
            if (!studentIds.includes(String(sid))) continue;
            try {
                let val = null;
                if (mark.values && mark.values[0] && mark.values[0].grade) {
                    val = mark.values[0].grade.five;
                }
                if (val == null) {
                    val = parseFloat(mark.name || mark.value);
                }
                if (val != null && val >= 2 && val <= 5) {
                    if (!scores[sid]) scores[sid] = [];
                    scores[sid].push(val);
                }
            } catch (e) {}
        }
        const averages = {};
        for (const sid of studentIds) {
            const vals = scores[sid];
            averages[sid] = vals && vals.length > 0
                ? vals.reduce((a, b) => a + b, 0) / vals.length
                : null;
        }
        return averages;
    }

    function getExistingFinalMarks(profiles, subjectId, periodId) {
        const result = {};
        for (const p of profiles) {
            if (p.final_marks && Array.isArray(p.final_marks)) {
                const fm = p.final_marks.find(m =>
                    String(m.subject_id) === String(subjectId) &&
                    String(m.period_id) === String(periodId)
                );
                if (fm) result[p.id] = fm.mark;
            }
        }
        return result;
    }

    async function submitSingleFinalMark(payload, endpoint) {
        const ep = endpoint || CONFIG.finalMarksEndpoint;
        try {
            await apiFetch(ep, {
                method: CONFIG.finalMarksPayload.method || 'POST',
                body: JSON.stringify(payload),
            });
            return { success: true };
        } catch (e) {
            return { success: false, error: e.message };
        }
    }

    async function probeFinalMarksApi(studentId, subjectId, value, periodId) {
        const payload = CONFIG.finalMarksPayload.singleBody(studentId, subjectId, value, periodId);
        // Try primary endpoint
        const primary = CONFIG.finalMarksEndpoint;
        const primaryResult = await submitSingleFinalMark(payload, primary);
        if (primaryResult.success) {
            return { endpoint: primary, payload, success: true };
        }
        // Try fallbacks
        for (const fb of CONFIG.fallbackEndpoints) {
            if (fb === primary) continue;
            const result = await submitSingleFinalMark(payload, fb);
            if (result.success) {
                return { endpoint: fb, payload, success: true };
            }
        }
        return { endpoint: primary, payload, success: false, lastError: primaryResult.error };
    }

    function injectStyles() {
        if (document.getElementById('mss_fm_styles')) return;
        const css = `
            #mss-fm-root {
                all: initial;
                font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
                font-size: 14px;
                color: #2c3e50;
            }
            #mss-fm-floating-btn {
                position: fixed;
                bottom: 90px;
                right: 24px;
                z-index: 999999;
                width: 56px;
                height: 56px;
                border-radius: 50%;
                background: linear-gradient(135deg, #e67e22 0%, #d35400 100%);
                color: white;
                box-shadow: 0 4px 18px rgba(230, 126, 34, 0.4);
                border: none;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: center;
                transition: all 0.25s cubic-bezier(0.4, 0, 0.2, 1);
            }
            #mss-fm-floating-btn:hover {
                transform: scale(1.08) translateY(-2px);
                box-shadow: 0 6px 24px rgba(230, 126, 34, 0.5);
            }
            #mss-fm-floating-btn svg {
                width: 24px;
                height: 24px;
                fill: white;
            }
            #mss-fm-modal {
                position: fixed;
                bottom: 156px;
                right: 24px;
                z-index: 999998;
                width: 520px;
                height: 600px;
                background: rgba(255, 255, 255, 0.92);
                backdrop-filter: blur(20px) saturate(180%);
                -webkit-backdrop-filter: blur(20px) saturate(180%);
                border: 1px solid rgba(255, 255, 255, 0.45);
                box-shadow: 0 12px 40px rgba(0,0,0,0.14);
                border-radius: 20px;
                display: flex;
                flex-direction: column;
                overflow: hidden;
                transition: all 0.3s cubic-bezier(0.16, 1, 0.3, 1);
                transform-origin: bottom right;
                transform: scale(0);
                opacity: 0;
            }
            #mss-fm-modal.visible {
                transform: scale(1);
                opacity: 1;
            }
            #mss-fm-header {
                padding: 14px 20px;
                background: linear-gradient(135deg, rgba(230, 126, 22, 0.1) 0%, rgba(211, 84, 0, 0.05) 100%);
                border-bottom: 1px solid rgba(0,0,0,0.06);
                display: flex;
                justify-content: space-between;
                align-items: center;
            }
            #mss-fm-header h3 {
                margin: 0;
                font-weight: 700;
                font-size: 15px;
                color: #d35400;
                display: flex;
                align-items: center;
                gap: 8px;
            }
            #mss-fm-close-btn {
                background: none;
                border: none;
                font-size: 18px;
                color: #7f8c8d;
                cursor: pointer;
                padding: 4px;
                border-radius: 50%;
                width: 28px;
                height: 28px;
                display: flex;
                align-items: center;
                justify-content: center;
            }
            #mss-fm-close-btn:hover {
                background: rgba(0,0,0,0.05);
                color: #2c3e50;
            }
            #mss-fm-tabs {
                display: flex;
                background: rgba(0,0,0,0.02);
                border-bottom: 1px solid rgba(0,0,0,0.06);
                padding: 0 10px;
            }
            .mss-fm-tab-btn {
                flex: 1;
                padding: 10px 8px;
                background: none;
                border: none;
                font-size: 12px;
                font-weight: 600;
                color: #7f8c8d;
                cursor: pointer;
                transition: all 0.2s;
                border-bottom: 2px solid transparent;
                text-align: center;
            }
            .mss-fm-tab-btn.active {
                color: #d35400;
                border-bottom-color: #d35400;
            }
            .mss-fm-tab-btn:hover:not(.active) {
                color: #2c3e50;
                background: rgba(0,0,0,0.015);
            }
            #mss-fm-content {
                flex: 1;
                overflow-y: auto;
                padding: 16px;
                display: flex;
                flex-direction: column;
                gap: 12px;
            }
            .mss-fm-section-title {
                font-size: 11px;
                text-transform: uppercase;
                letter-spacing: 0.8px;
                color: #7f8c8d;
                font-weight: 700;
                margin-bottom: 4px;
            }
            .mss-fm-form-group {
                display: flex;
                flex-direction: column;
                gap: 6px;
            }
            .mss-fm-select, .mss-fm-input {
                padding: 10px 12px;
                border-radius: 10px;
                border: 1px solid rgba(0,0,0,0.12);
                background: white;
                font-size: 13.5px;
                outline: none;
                transition: all 0.2s;
            }
            .mss-fm-select:focus, .mss-fm-input:focus {
                border-color: #d35400;
                box-shadow: 0 0 0 3px rgba(211, 84, 0, 0.15);
            }
            .mss-fm-radio-group {
                display: grid;
                grid-template-columns: repeat(5, 1fr);
                gap: 6px;
            }
            .mss-fm-radio-btn {
                position: relative;
            }
            .mss-fm-radio-btn input {
                position: absolute;
                opacity: 0;
                width: 0;
                height: 0;
            }
            .mss-fm-radio-label {
                display: block;
                padding: 8px 4px;
                text-align: center;
                border: 1px solid rgba(0,0,0,0.1);
                border-radius: 8px;
                cursor: pointer;
                font-size: 11px;
                font-weight: 500;
                background: white;
                transition: all 0.2s;
            }
            .mss-fm-radio-btn input:checked + .mss-fm-radio-label {
                background: #d35400;
                color: white;
                border-color: #d35400;
                box-shadow: 0 2px 8px rgba(211, 84, 0, 0.25);
            }
            .mss-fm-radio-btn:hover:not(:checked) .mss-fm-radio-label {
                background: rgba(0,0,0,0.02);
            }
            .mss-fm-btn-primary {
                background: linear-gradient(135deg, #e67e22 0%, #d35400 100%);
                color: white;
                border: none;
                padding: 12px;
                border-radius: 10px;
                font-weight: 600;
                font-size: 14px;
                cursor: pointer;
                transition: all 0.2s;
                box-shadow: 0 4px 12px rgba(211, 84, 0, 0.2);
                display: flex;
                align-items: center;
                justify-content: center;
                gap: 8px;
            }
            .mss-fm-btn-primary:hover {
                transform: translateY(-1px);
                box-shadow: 0 6px 16px rgba(211, 84, 0, 0.3);
            }
            .mss-fm-btn-primary:disabled {
                opacity: 0.6;
                cursor: not-allowed;
                transform: none;
            }
            .mss-fm-btn-secondary {
                background: white;
                color: #2c3e50;
                border: 1px solid rgba(0,0,0,0.15);
                padding: 10px;
                border-radius: 8px;
                font-weight: 500;
                font-size: 13px;
                cursor: pointer;
                transition: all 0.2s;
                text-align: center;
            }
            .mss-fm-btn-secondary:hover {
                background: rgba(0,0,0,0.02);
            }
            .mss-fm-preview-container {
                overflow-x: auto;
                border: 1px solid rgba(0,0,0,0.08);
                border-radius: 10px;
                background: white;
                max-height: 340px;
            }
            .mss-fm-table {
                width: 100%;
                border-collapse: collapse;
                font-size: 11.5px;
                text-align: left;
            }
            .mss-fm-table th {
                background: rgba(0,0,0,0.03);
                padding: 7px 8px;
                font-weight: 600;
                border-bottom: 1px solid rgba(0,0,0,0.08);
                white-space: nowrap;
            }
            .mss-fm-table td {
                padding: 7px 8px;
                border-bottom: 1px solid rgba(0,0,0,0.04);
            }
            .mss-fm-badge {
                font-weight: bold;
                padding: 2px 6px;
                border-radius: 4px;
                font-size: 11px;
            }
            .mss-fm-badge-5 { background: rgba(76, 175, 80, 0.15); color: #2e7d32; }
            .mss-fm-badge-4 { background: rgba(33, 150, 243, 0.15); color: #1565c0; }
            .mss-fm-badge-3 { background: rgba(255, 152, 0, 0.15); color: #ef6c00; }
            .mss-fm-badge-2 { background: rgba(244, 67, 54, 0.15); color: #c62828; }
            .mss-fm-warning {
                color: #d35400;
                font-weight: 600;
                font-size: 11px;
            }
            .mss-fm-success {
                color: #2e7d32;
                font-weight: 600;
                font-size: 11px;
            }
            .mss-fm-existent {
                color: #7f8c8d;
                font-style: italic;
                font-size: 11px;
            }
            #mss-fm-logs {
                flex: 1;
                background: #1e1e1e;
                color: #d4d4d4;
                font-family: monospace;
                font-size: 11px;
                padding: 10px;
                border-radius: 10px;
                overflow-y: auto;
                display: flex;
                flex-direction: column;
                gap: 3px;
            }
            .mss-fm-log-entry { line-height: 1.4; }
            .mss-fm-log-info { color: #d4d4d4; }
            .mss-fm-log-success { color: #4caf50; }
            .mss-fm-log-warning { color: #ffeb3b; }
            .mss-fm-log-error { color: #f44336; }
            #mss-fm-progress-bar-container {
                background: rgba(0,0,0,0.06);
                height: 8px;
                border-radius: 4px;
                overflow: hidden;
            }
            #mss-fm-progress-bar {
                background: linear-gradient(90deg, #e67e22 0%, #f39c12 100%);
                height: 100%;
                width: 0%;
                transition: width 0.2s;
            }
            .mss-fm-summary-card {
                background: white;
                border: 1px solid rgba(0,0,0,0.08);
                border-radius: 10px;
                padding: 12px;
            }
            .mss-fm-info-badge {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                padding: 3px 8px;
                border-radius: 6px;
                font-size: 11px;
                font-weight: 600;
            }
            .mss-fm-info-badge.orange { background: rgba(230, 126, 34, 0.12); color: #d35400; }
            .mss-fm-info-badge.green { background: rgba(76, 175, 80, 0.12); color: #2e7d32; }
            .mss-fm-info-badge.red { background: rgba(244, 67, 54, 0.12); color: #c62828; }
            .mss-fm-info-badge.blue { background: rgba(33, 150, 243, 0.12); color: #1565c0; }
        `;
        GM_addStyle(css);
    }

    function hideModal() {
        const el = document.getElementById('mss-fm-modal');
        if (el) el.classList.remove('visible');
    }

    function switchTab(tab) {
        state.activeTab = tab;
        document.querySelectorAll('.mss-fm-tab-btn').forEach(b => {
            b.classList.toggle('active', b.getAttribute('data-tab') === tab);
        });
        renderContent();
    }

    function ensureUI() {
        if (!document.body) return;
        injectStyles();
        let root = document.getElementById('mss-fm-root');
        if (!root) {
            root = document.createElement('div');
            root.id = 'mss-fm-root';
            root.innerHTML = `
                <button id="mss-fm-floating-btn" title="Триместровые отметки">
                    <svg viewBox="0 0 24 24">
                        <path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-7 14l-5-5 1.41-1.41L12 14.17l4.59-4.58L18 11l-6 6z"/>
                    </svg>
                </button>
                <div id="mss-fm-modal">
                    <div id="mss-fm-header">
                        <h3>📊 Итоговые отметки</h3>
                        <button id="mss-fm-close-btn">✕</button>
                    </div>
                    <div id="mss-fm-tabs">
                        <button class="mss-fm-tab-btn active" data-tab="main">Запуск</button>
                        <button class="mss-fm-tab-btn" data-tab="preview">Превью</button>
                        <button class="mss-fm-tab-btn" data-tab="logs">Консоль</button>
                    </div>
                    <div id="mss-fm-content"></div>
                </div>
            `;
            document.body.appendChild(root);

            document.getElementById('mss-fm-floating-btn').addEventListener('click', () => {
                document.getElementById('mss-fm-modal').classList.toggle('visible');
            });
            document.getElementById('mss-fm-close-btn').addEventListener('click', hideModal);

            document.querySelectorAll('.mss-fm-tab-btn').forEach(btn => {
                btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
            });

            switchTab('main');
            loadGroups();
        }
    }

    function addLog(text, type = 'info') {
        const now = new Date();
        const timeStr = now.toTimeString().split(' ')[0];
        state.logs.push({ time: timeStr, text, type });
        console.log(`[Итоговые отметки] [${type}] ${text}`);
        if (state.activeTab === 'logs') {
            const container = document.getElementById('mss-fm-logs');
            if (container) {
                const entry = document.createElement('div');
                entry.className = `mss-fm-log-entry mss-fm-log-${type}`;
                entry.textContent = `[${timeStr}] ${text}`;
                container.appendChild(entry);
                container.scrollTop = container.scrollHeight;
            }
        }
    }

    function renderContent() {
        const content = document.getElementById('mss-fm-content');
        if (!content) return;

        if (state.activeTab === 'main') {
            const selectedGroup = state.groups.find(g => String(g.id) === String(state.selectedGroupId));
            const hw = selectedGroup ? computeHoursPerWeek(state.scheduleItems, selectedGroup.id) : '—';
            const minMarks = selectedGroup ? getMinRequiredMarks(hw) : '—';

            content.innerHTML = `
                <div class="mss-fm-form-group">
                    <div class="mss-fm-section-title">1. Выберите класс (группу)</div>
                    <select id="mss-fm-group-select" class="mss-fm-select">
                        <option value="">Загрузка групп...</option>
                    </select>
                    ${selectedGroup ? `
                        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
                            <span class="mss-fm-info-badge orange">📚 ${selectedGroup.subject_name}</span>
                            <span class="mss-fm-info-badge blue">⏱ ${hw} ч/нед</span>
                            <span class="mss-fm-info-badge green">📝 мин. ${minMarks} оценок</span>
                        </div>
                    ` : ''}
                </div>
                <div class="mss-fm-form-group">
                    <div class="mss-fm-section-title">2. Выберите период</div>
                    <div class="mss-fm-radio-group">
                        ${['1', '2', '3', 'year'].map(t => `
                            <div class="mss-fm-radio-btn">
                                <input type="radio" id="fm-per-${t}" name="fm-period" value="${t}"
                                    ${state.trimester === t ? 'checked' : ''}>
                                <label class="mss-fm-radio-label" for="fm-per-${t}">${TRIMESTER_DATES[t].label}</label>
                            </div>
                        `).join('')}
                    </div>
                </div>
                <div class="mss-fm-form-group" style="background:rgba(230,126,22,0.06);border-radius:10px;padding:8px 10px;">
                    <div style="font-size:11px;color:#d35400;font-weight:600;margin-bottom:4px;">
                        🔧 Выставляется отметка за период
                    </div>
                    <div style="font-size:11px;color:#666;line-height:1.4;">
                        • Триместровая — по среднему баллу за выбранный триместр<br>
                        • Годовая — по всем оценкам за год (весь год)<br>
                        • Промежуточная аттестация = годовая отметка
                    </div>
                </div>
                <div style="font-size:10px;color:#95a5a6;">
                    API: <code style="font-size:10px;">${CONFIG.finalMarksEndpoint}</code>
                </div>
                <div style="display:flex;gap:8px;margin-top:8px;">
                    <button id="mss-fm-analyze-btn" class="mss-fm-btn-primary" style="flex:1;">
                        📊 Анализировать выбранный класс
                    </button>
                </div>
                <div style="display:flex;gap:8px;">
                    <button id="mss-fm-all-groups-btn" class="mss-fm-btn-primary" style="flex:1;padding:10px;font-size:13px;
                        background:linear-gradient(135deg,#27ae60 0%,#1e8449 100%);box-shadow:0 4px 12px rgba(39,174,96,0.2);">
                        🌐 Выставить всем группам
                    </button>
                </div>
            `;

            document.querySelectorAll('input[name="fm-period"]').forEach(r => {
                r.addEventListener('change', e => { state.trimester = e.target.value; });
            });

            const sel = document.getElementById('mss-fm-group-select');
            sel.innerHTML = state.groups.length === 0
                ? '<option value="">Нет групп</option>'
                : state.groups.map(g => {
                    const hw = computeHoursPerWeek(state.scheduleItems, g.id);
                    const selected = String(g.id) === String(state.selectedGroupId) ? 'selected' : '';
                    return `<option value="${g.id}" ${selected}>${g.group_name} (${g.subject_name}, ${hw}ч/н)</option>`;
                }).join('');

            sel.addEventListener('change', e => {
                state.selectedGroupId = e.target.value;
                renderContent();
            });

            document.getElementById('mss-fm-analyze-btn').addEventListener('click', analyzeGroup);
            document.getElementById('mss-fm-all-groups-btn').addEventListener('click', submitAllGroups);

        } else if (state.activeTab === 'preview') {
            if (state.students.length === 0) {
                content.innerHTML = `
                    <div style="text-align:center;color:#7f8c8d;padding-top:50px;">
                        <div style="font-size:48px;margin-bottom:10px;">📋</div>
                        <div>Класс не проанализирован.<br>Перейдите во вкладку <b>Запуск</b>.</div>
                    </div>
                `;
                return;
            }

            const selectedGroup = state.groups.find(g => String(g.id) === String(state.selectedGroupId));
            const hw = selectedGroup ? computeHoursPerWeek(state.scheduleItems, selectedGroup.id) : '—';
            const minMarks = selectedGroup ? getMinRequiredMarks(hw) : 3;
            const deficient = state.students.filter(s => s.markCount < minMarks);
            const ready = state.students.filter(s => s.markCount >= minMarks);

            let rowsHtml = '';
            state.students.forEach((s, idx) => {
                const grade = s.grade;
                const badgeClass = grade === 5 ? 'mss-fm-badge-5' : grade === 4 ? 'mss-fm-badge-4' : grade === 3 ? 'mss-fm-badge-3' : 'mss-fm-badge-2';
                const gradeLabel = grade ? getGradeLabel(grade) : '—';
                const hasEnough = s.markCount >= minMarks;
                const statusBadge = s.status === 'ok'
                    ? '<span class="mss-fm-success">✅</span>'
                    : s.status === 'error'
                        ? '<span class="mss-fm-log-error">❌</span>'
                        : s.finalMark !== null
                            ? '<span class="mss-fm-existent">🔒 есть</span>'
                            : hasEnough ? '' : '<span class="mss-fm-warning">⚠️</span>';

                rowsHtml += `
                    <tr>
                        <td><input type="checkbox" class="mss-fm-student-check" data-idx="${idx}"
                            ${s.selected ? 'checked' : ''}></td>
                        <td style="font-weight:500;">${s.name}</td>
                        <td>${s.avg !== null ? s.avg.toFixed(2) : '—'}</td>
                        <td>${s.markCount}</td>
                        <td><span class="mss-fm-badge ${badgeClass}">${gradeLabel}</span></td>
                        <td>${statusBadge}</td>
                    </tr>
                `;
            });

            const groupInfo = selectedGroup
                ? `<span class="mss-fm-info-badge orange">${selectedGroup.group_name}</span>
                   <span class="mss-fm-info-badge blue">${hw} ч/нед, мин ${minMarks} оценок</span>
                   <span class="mss-fm-info-badge green">готово: ${ready.length}</span>
                   ${deficient.length > 0 ? `<span class="mss-fm-info-badge red">не хватает: ${deficient.length}</span>` : ''}`
                : '';

            content.innerHTML = `
                <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
                    ${groupInfo}
                </div>
                ${deficient.length > 0 ? `
                    <div style="background:rgba(230,126,34,0.08);border:1px solid rgba(230,126,34,0.2);border-radius:8px;padding:10px;">
                        <div style="font-weight:600;color:#d35400;font-size:12px;margin-bottom:4px;">
                            ⚠️ Ученикам не хватает оценок для выставления отметки
                        </div>
                        <div style="font-size:11px;color:#666;">
                            ${deficient.map(d =>
                                `<div>• ${d.name} — ${d.markCount} оценок (нужно ${minMarks})</div>`
                            ).join('')}
                        </div>
                    </div>
                ` : ''}
                <div style="font-size:12px;font-weight:600;display:flex;justify-content:space-between;align-items:center;">
                    <div>Ученики (${state.students.length})</div>
                    <div style="display:flex;gap:8px;">
                        <span style="cursor:pointer;color:#d35400;" id="mss-fm-sel-all">Выбрать всех</span> ·
                        <span style="cursor:pointer;color:#d35400;" id="mss-fm-sel-ready">Готовых</span> ·
                        <span style="cursor:pointer;color:#d35400;" id="mss-fm-sel-none">Никого</span>
                    </div>
                </div>
                <div class="mss-fm-preview-container">
                    <table class="mss-fm-table">
                        <thead>
                            <tr>
                                <th style="width:24px;"></th>
                                <th>Ученик</th>
                                <th>Ср. балл</th>
                                <th>Оценок</th>
                                <th>Отметка</th>
                                <th style="width:30px;">Ст.</th>
                            </tr>
                        </thead>
                        <tbody>${rowsHtml}</tbody>
                    </table>
                </div>
                <div style="display:flex;gap:8px;margin-top:4px;">
                    <button id="mss-fm-submit-btn" class="mss-fm-btn-primary" style="flex:1;"
                        ${state.submitting ? 'disabled' : ''}>
                        ${state.submitting ? '⏳ Отправка...' : '🚀 Выставить всем'}
                    </button>
                    <button id="mss-fm-test-btn" class="mss-fm-btn-secondary" style="flex:0 0 auto;padding:12px 14px;font-size:12px;"
                        ${state.submitting ? 'disabled' : ''}>
                        🔬 Тест (1 ученик)
                    </button>
                </div>
                <div style="font-size:10px;color:#95a5a6;text-align:center;margin-top:2px;">
                    Endpoint: <code style="font-size:10px;">${CONFIG.finalMarksEndpoint}</code>
                </div>
            `;

            document.getElementById('mss-fm-sel-all').addEventListener('click', () => {
                state.students.forEach(s => s.selected = true);
                switchTab('preview');
            });
            document.getElementById('mss-fm-sel-ready').addEventListener('click', () => {
                state.students.forEach(s => s.selected = s.markCount >= minMarks);
                switchTab('preview');
            });
            document.getElementById('mss-fm-sel-none').addEventListener('click', () => {
                state.students.forEach(s => s.selected = false);
                switchTab('preview');
            });
            document.getElementById('mss-fm-submit-btn').addEventListener('click', submitAllMarks);
            document.getElementById('mss-fm-test-btn').addEventListener('click', testSubmitSingle);

            content.querySelectorAll('.mss-fm-student-check').forEach(ch => {
                ch.addEventListener('change', e => {
                    const idx = parseInt(e.target.getAttribute('data-idx'));
                    state.students[idx].selected = e.target.checked;
                });
            });

        } else if (state.activeTab === 'logs') {
            const total = state.students.filter(s => s.selected).length;
            const done = state.students.filter(s => s.status === 'ok' || s.status === 'error').length;
            const pct = total > 0 ? Math.round((done / total) * 100) : 0;

            content.innerHTML = `
                <div style="font-size:12px;font-weight:600;display:flex;justify-content:space-between;">
                    <div>Консоль</div>
                    <div id="mss-fm-clear-logs" style="cursor:pointer;color:#7f8c8d;font-size:11px;">Очистить</div>
                </div>
                <div id="mss-fm-logs">
                    ${state.logs.map(l => `<div class="mss-fm-log-entry mss-fm-log-${l.type}">[${l.time}] ${l.text}</div>`).join('')}
                </div>
                ${state.students.length > 0 ? `
                    <div style="display:flex;flex-direction:column;gap:4px;margin-top:5px;">
                        <div style="display:flex;justify-content:space-between;font-size:11px;font-weight:600;">
                            <div>Прогресс: ${done}/${total}</div>
                            <div>${pct}%</div>
                        </div>
                        <div id="mss-fm-progress-bar-container">
                            <div id="mss-fm-progress-bar" style="width:${pct}%;"></div>
                        </div>
                    </div>
                ` : ''}
            `;

            const logsEl = document.getElementById('mss-fm-logs');
            if (logsEl) logsEl.scrollTop = logsEl.scrollHeight;

            document.getElementById('mss-fm-clear-logs').addEventListener('click', () => {
                state.logs = [];
                switchTab('logs');
            });
        }
    }

    async function loadGroups() {
        try {
            if (!authState.token && !authState.profileId) {
                addLog('Ожидание авторизации...', 'warning');
            }
            state.groups = await fetchMyGroups();
            addLog(`Загружено групп: ${state.groups.length}`, 'success');
            renderContent();
        } catch (e) {
            addLog(`Ошибка загрузки групп: ${e.message}`, 'error');
        }
    }

    async function analyzeGroup() {
        const gid = state.selectedGroupId;
        if (!gid) { alert('Выберите группу!'); return; }

        const group = state.groups.find(g => String(g.id) === String(gid));
        if (!group) { alert('Группа не найдена'); return; }

        const hw = computeHoursPerWeek(state.scheduleItems, gid);
        const minRequired = getMinRequiredMarks(hw);
        const dates = TRIMESTER_DATES[state.trimester];

        state.students = [];
        switchTab('logs');
        addLog(`=== АНАЛИЗ: ${group.group_name} (${group.subject_name}) ===`);
        addLog(`Часов в неделю: ${hw}, минимально оценок: ${minRequired}`);
        addLog(`Период: ${dates.label} (${dates.start} — ${dates.end})`);

        addLog(`Endpoint: ${CONFIG.finalMarksEndpoint}`);

        try {
            addLog('Загружаю учеников...');
            const rawStudents = await loadStudents(gid);
            const profiles = Array.isArray(rawStudents) ? rawStudents : (rawStudents.items || []);
            const validStudents = profiles.filter(s => s.person_id);
            addLog(`Учеников: ${validStudents.length}`);

            addLog('Загружаю оценки за период...');
            const marksData = await loadMarks(gid, dates.start, dates.end);

            const studentIds = validStudents.map(s => String(s.id));
            const avgMap = computeAverages(marksData, studentIds);
            addLog(`Средний балл рассчитан для ${Object.keys(avgMap).filter(k => avgMap[k] !== null).length} учеников`);

            const existingMarksMap = getExistingFinalMarks(profiles, group.subject_id, CONFIG.academicYearId);

            // Log first student's fields for debugging
            if (validStudents.length > 0) {
                const firstKeys = Object.keys(validStudents[0]).filter(k => !k.startsWith('_'));
                console.log('[Итоговые отметки] Поля первого ученика:', firstKeys);
            }

            const studentsList = [];
            for (const s of validStudents) {
                const name = getStudentName(s);
                const avg = avgMap[s.id];

                const marksForStudent = marksData.filter(m =>
                    String(m.student_profile_id || m.student_id) === String(s.id)
                );
                let markCount = 0;
                for (const m of marksForStudent) {
                    let val = null;
                    if (m.values && m.values[0] && m.values[0].grade) {
                        val = m.values[0].grade.five;
                    }
                    if (val == null) val = parseFloat(m.name || m.value);
                    if (val != null && val >= 2 && val <= 5) markCount++;
                }

                const grade = getGradeFromAverage(avg);
                const existingFinal = existingMarksMap[s.id] || null;

                studentsList.push({
                    id: s.id,
                    person_id: s.person_id,
                    name,
                    avg,
                    markCount,
                    grade,
                    hasFinalMark: existingFinal !== null,
                    finalMark: existingFinal,
                    selected: markCount >= minRequired,
                    status: null,
                    subject_id: group.subject_id,
                });
            }

            state.students = studentsList.sort((a, b) => a.name.localeCompare(b.name));
            addLog('Анализ завершён', 'success');

            const deficient = state.students.filter(s => s.markCount < minRequired);
            if (deficient.length > 0) {
                addLog(`⚠️ У ${deficient.length} учеников недостаточно оценок:`, 'warning');
                deficient.forEach(d => addLog(`   ${d.name} — ${d.markCount} оценок (нужно ${minRequired})`, 'warning'));
            }

            const ready = state.students.filter(s => s.markCount >= minRequired);
            addLog(`Готовы к выставлению: ${ready.length} учеников`, 'success');

            switchTab('preview');
        } catch (e) {
            addLog(`Ошибка: ${e.message}`, 'error');
        }
    }

    async function sendGrade(student, group, periodId) {
        const payload = CONFIG.finalMarksPayload.singleBody(
            student.id,
            student.subject_id || group.subject_id,
            student.grade,
            periodId
        );
        return submitSingleFinalMark(payload);
    }

    async function submitAllMarks() {
        const toSubmit = state.students.filter(s => s.selected && s.grade !== null);
        if (toSubmit.length === 0) {
            alert('Нет учеников для выставления отметок!');
            return;
        }

        const group = state.groups.find(g => String(g.id) === String(state.selectedGroupId));
        if (!group) { alert('Группа не выбрана'); return; }

        const dates = TRIMESTER_DATES[state.trimester];
        const confirmText = `Выставить отметки ${toSubmit.length} ученикам группы "${group.group_name}"?\n\n`
            + `Период: ${dates.label}\n`
            + `Предмет: ${group.subject_name}\n`
            + `Endpoint: ${CONFIG.finalMarksEndpoint}`;

        if (!confirm(confirmText)) return;

        state.submitting = true;
        switchTab('logs');
        addLog(`=== ВЫСТАВЛЕНИЕ ОТМЕТОК ===`);
        addLog(`Группа: ${group.group_name}`);
        addLog(`Endpoint: ${CONFIG.finalMarksEndpoint}`);
        addLog(`Учеников к отправке: ${toSubmit.length}`);

        let success = 0;
        let errors = 0;

        for (let i = 0; i < state.students.length; i++) {
            const s = state.students[i];
            if (!s.selected || s.grade === null) continue;

            const pct = Math.round((i + 1) / state.students.length * 100);
            addLog(`[${pct}%] ${s.name} (ср. ${s.avg ? s.avg.toFixed(2) : '—'} → ${s.grade})...`);

            try {
                const result = await sendGrade(s, group, CONFIG.academicYearId);
                if (result.success) {
                    s.status = 'ok';
                    success++;
                    addLog(`✅ ${s.name} — ${s.grade}`, 'success');
                } else {
                    throw new Error(result.error);
                }
            } catch (e) {
                s.status = 'error';
                errors++;
                addLog(`❌ ${s.name}: ${e.message}`, 'error');
            }

            const done = state.students.filter(st => st.status === 'ok' || st.status === 'error').length;
            updateProgress(done, state.students.length);
            await new Promise(r => setTimeout(r, 300));
        }

        state.submitting = false;
        addLog(`=== ГОТОВО ===`, 'success');
        addLog(`✅ Успешно: ${success}, ❌ Ошибок: ${errors}`, 'info');

        if (errors > 0 && success === 0) {
            addLog(`💡 Возможно, нужно изменить endpoint или формат payload.`, 'warning');
            addLog(`💡 Открой F12 → Network, поставь отметку вручную в журнале,`, 'warning');
            addLog(`💡 скопируй URL запроса и Body, обнови CONFIG в скрипте.`, 'warning');
        }

        alert(`Выставление завершено!\n\n✅ Успешно: ${success}\n❌ Ошибок: ${errors}`);
        switchTab('preview');
    }

    async function testSubmitSingle() {
        const group = state.groups.find(g => String(g.id) === String(state.selectedGroupId));
        if (!group || state.students.length === 0) {
            alert('Сначала выполните анализ класса');
            return;
        }
        const firstReady = state.students.find(s => s.grade !== null);
        if (!firstReady) { alert('Нет учеников с рассчитанной отметкой'); return; }

        addLog(`🔬 Тестовая отправка для: ${firstReady.name}`, 'info');
        addLog(`Endpoint: ${CONFIG.finalMarksEndpoint}`, 'info');
        const payload = CONFIG.finalMarksPayload.singleBody(
            firstReady.id,
            firstReady.subject_id || group.subject_id,
            firstReady.grade,
            CONFIG.academicYearId
        );
        addLog(`Payload: ${JSON.stringify(payload)}`, 'info');

        const result = await sendGrade(firstReady, group, CONFIG.academicYearId);
        if (result.success) {
            addLog(`✅ Тест пройден! Отметка выставлена.`, 'success');
            firstReady.status = 'ok';
        } else {
            addLog(`❌ Ошибка: ${result.error}`, 'error');
            addLog(`💡 Нужно изменить CONFIG.finalMarksEndpoint или формат payload.`, 'warning');
        }
        switchTab('logs');
    }

    async function submitAllGroups() {
        if (state.groups.length === 0) {
            alert('Нет загруженных групп. Дождитесь загрузки.');
            return;
        }

        const dates = TRIMESTER_DATES[state.trimester];
        const confirmText = `Выставить отметки ВСЕМ ученикам во ВСЕХ (${state.groups.length}) группах?\n\n`
            + `Период: ${dates.label}\n`
            + `Endpoint: ${CONFIG.finalMarksEndpoint}\n\n`
            + `✅ Группы-замены уже отфильтрованы.\n`
            + `❌ Это действие нельзя отменить.`;

        if (!confirm(confirmText)) return;

        state.submitting = true;
        switchTab('logs');
        addLog(`=== ВЫСТАВЛЕНИЕ ВСЕМ ГРУППАМ ===`);
        addLog(`Период: ${dates.label}`);
        addLog(`Всего групп: ${state.groups.length}`);
        addLog(`Endpoint: ${CONFIG.finalMarksEndpoint}`);

        let totalSuccess = 0;
        let totalErrors = 0;
        let totalStudents = 0;
        let totalGroupsOk = 0;
        let totalGroupsError = 0;

        for (let gi = 0; gi < state.groups.length; gi++) {
            const group = state.groups[gi];
            const hw = computeHoursPerWeek(state.scheduleItems, group.id);
            const minRequired = getMinRequiredMarks(hw);

            addLog(`\n[${gi + 1}/${state.groups.length}] ${group.group_name} (${group.subject_name}, ${hw}ч/н)`);

            try {
                const rawStudents = await loadStudents(group.id);
                const profiles = Array.isArray(rawStudents) ? rawStudents : (rawStudents.items || []);
                const validStudents = profiles.filter(s => s.person_id);

                if (validStudents.length === 0) {
                    addLog(`  ⏭️ Нет учеников`, 'warning');
                    continue;
                }

                const marksData = await loadMarks(group.id, dates.start, dates.end);
                const studentIds = validStudents.map(s => String(s.id));
                const avgMap = computeAverages(marksData, studentIds);

                let groupOk = 0;
                let groupErr = 0;

                for (const s of validStudents) {
                    const avg = avgMap[s.id];
                    const grade = getGradeFromAverage(avg);

                    if (grade === null) continue;

                    // Check minimum marks
                    let actualMarkCount = 0;
                    for (const m of marksData) {
                        if (String(m.student_profile_id || m.student_id) !== String(s.id)) continue;
                        let val = null;
                        if (m.values && m.values[0] && m.values[0].grade) val = m.values[0].grade.five;
                        if (val == null) val = parseFloat(m.name || m.value);
                        if (val != null && val >= 2 && val <= 5) actualMarkCount++;
                    }

                    if (actualMarkCount < minRequired) {
                        groupErr++;
                        continue;
                    }

                    try {
                        const result = await sendGrade(
                            { id: s.id, grade, subject_id: group.subject_id },
                            group,
                            CONFIG.academicYearId
                        );
                        if (result.success) {
                            groupOk++;
                        } else {
                            groupErr++;
                        }
                    } catch (e) {
                        groupErr++;
                    }

                    await new Promise(r => setTimeout(r, 150));
                }

                totalSuccess += groupOk;
                totalErrors += groupErr;
                totalStudents += validStudents.length;
                totalGroupsOk++;
                addLog(`  ✅ Успешно: ${groupOk}, пропущено/ошибок: ${groupErr}`, groupErr > 0 ? 'warning' : 'success');

            } catch (e) {
                totalGroupsError++;
                addLog(`  ❌ Ошибка группы: ${e.message}`, 'error');
            }

            updateProgressAll(gi + 1, state.groups.length);
        }

        state.submitting = false;
        addLog(`\n=== ВСЕ ГРУППЫ ОБРАБОТАНЫ ===`, 'success');
        addLog(`✅ Групп обработано: ${totalGroupsOk}`, 'success');
        addLog(`📊 Всего учеников: ${totalStudents}`);
        addLog(`✅ Выставлено: ${totalSuccess}`);
        addLog(`❌ Пропущено/ошибок: ${totalErrors}`, totalErrors > 0 ? 'warning' : 'info');

        alert(`Готово!\n\nГрупп обработано: ${totalGroupsOk}\nУчеников: ${totalStudents}\n✅ Выставлено: ${totalSuccess}\n❌ Пропущено/ошибок: ${totalErrors}`);
        switchTab('logs');
    }

    function updateProgressAll(current, total) {
        const bar = document.getElementById('mss-fm-progress-bar');
        if (bar) bar.style.width = `${Math.round((current / total) * 100)}%`;
    }

    function updateProgress(current, total) {
        const bar = document.getElementById('mss-fm-progress-bar');
        if (bar) bar.style.width = `${Math.round((current / total) * 100)}%`;
    }

    function startUIObserver() {
        ensureUI();
        if (typeof MutationObserver !== 'undefined') {
            const observer = new MutationObserver(() => {
                if (!document.getElementById('mss-fm-root') && document.body) {
                    ensureUI();
                }
            });
            if (document.body) {
                observer.observe(document.body, { childList: true });
            } else {
                setTimeout(() => {
                    if (document.body) {
                        observer.observe(document.body, { childList: true });
                        ensureUI();
                    }
                }, 500);
            }
        }
        setInterval(() => {
            if (!document.getElementById('mss-fm-root') && document.body) {
                ensureUI();
            }
        }, 2000);
    }

    function init() {
        startUIObserver();
    }

    console.log('[Итоговые отметки] Скрипт загружен, readyState:', document.readyState);

    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        init();
    } else {
        document.addEventListener('DOMContentLoaded', init);
    }
})();
