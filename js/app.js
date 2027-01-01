/* ============================================================
   Bot Roster - vanilla JS SPA.
   Talks to /api/*.php endpoints. State kept in module-level vars.
   ============================================================ */

'use strict';

// --- App state ---------------------------------------------------------
const state = {
    account_id: null,
    character: null,
    bots: [],
    selected_bot: null,
    bot_equipment: [],
    bot_items: {},        // item_id -> item row (for currently-viewed bot)
    player_items: [],     // full inventory rows
    player_items_by_id: {},
    equipment_selected_source: null, // slot in player inventory
    bot_vault: [],        // bot-bound items the bot is not wearing (bot_vault rows)
    vault_available: false,
    vault_selected: null, // vault_id picked for ^vaultequip
    active_tab: 'equipment',
    active_inv_tab: 'worn',
    spells: [],
    spell_filter: '',
    spell_sort: 'level_asc',
    only_overrides: false,
    show_inactive: false, // spells the server never loads for this bot
    tactics: null,        // saved ^tactics overrides of the character

    // Roster controls
    roster_search: '',
    roster_sort: 'level_desc',
    favorites: new Set(),        // Set<bot_id> pinned for the current character
    collapsed_groups: new Set(), // Set<role_key> for user-collapsed sections
    raid_roster: new Set(),      // Set<bot_id> currently in the ^raidcreate roster
    contract_items: {},          // item_id -> item row, for epics and other contract rewards
    epic_filter: null,           // null | 'errands' | 'ready' | 'killed' | 'trip' | 'done'
};

// --- EQ visual helpers ------------------------------------------------
// charbrowser packs every 40x40 icon into 10x10 spritesheets, one file per
// 100 icons starting at icon id 500. We reference them directly from
// /charbrowser/images/ rather than duplicating the ~18 MB of PNGs into
// botroster's repo.
const CHARBROWSER_ROOT = '/charbrowser/images';

function itemIconStyle(iconId) {
    const n = +iconId;
    if (!n || n < 500) return '';
    const sheet  = Math.floor((n - 500) / 100) + 1;
    const offset = (n - 500) % 100;
    const col    = Math.floor(offset / 10);
    const row    = offset % 10;
    return `background-image: url('${CHARBROWSER_ROOT}/itemsheets/${sheet}.png'); ` +
           `background-position: ${-col * 40}px ${-row * 40}px;`;
}

function itemIconHtml(item, extraClass = '') {
    if (!item || !+item.icon) return '';
    return `<span class="eq-icon ${extraClass}" style="${itemIconStyle(item.icon)}"></span>`;
}

// race+gender+face -> PNG in charbrowser's faces dir.
// Barbarian faces carry the woad as woad * 10 + face (76 = woad 7, face 6), and
// the server sends the client only the last digit, so do the same here.
// charbrowser ships faces 1-8; anything outside is clamped to that range.
function facePath(race, gender, face) {
    const r = +race || 1, g = +gender || 0;
    const f = Math.min(Math.max((+face || 0) % 10, 1), 8);
    return `${CHARBROWSER_ROOT}/faces/race_${r}_gender_${g}_face_${f}.png`;
}
function classMonogramHtml(classId, extraClass = '') {
    if (!classId) return '';
    return `<img class="class-monogram ${extraClass}" src="${CHARBROWSER_ROOT}/monograms/${+classId}.gif" alt="" title="${className(+classId)}">`;
}

// --- Roster: role mapping + favorites persistence ---------------------
const CLASS_ROLE = {
    1:  'tanks',   3:  'tanks',   5:  'tanks',      // War, Pal, SK
    2:  'healers', 6:  'healers', 10: 'healers',    // Cle, Dru, Sha
    7:  'melee',   9:  'melee',   4:  'melee',      // Mnk, Rog, Rng
    15: 'melee',   16: 'melee',                     // Bst, Ber
    12: 'casters', 13: 'casters', 11: 'casters',    // Wiz, Mag, Nec
    8:  'utility', 14: 'utility',                   // Brd, Enc
};
const ROLE_ORDER = ['tanks', 'healers', 'melee', 'casters', 'utility'];
const ROLE_LABEL = {
    tanks:   'Tanks',
    healers: 'Healers',
    melee:   'Melee DPS',
    casters: 'Caster DPS',
    utility: 'Utility',
};
function classRole(classId) { return CLASS_ROLE[+classId] || 'utility'; }

const FAV_KEY_PREFIX = 'botroster.favs.';
const COLLAPSE_KEY_PREFIX = 'botroster.collapse.';
function favKey()      { return FAV_KEY_PREFIX + (state.character?.id || '0'); }
function collapseKey() { return COLLAPSE_KEY_PREFIX + (state.character?.id || '0'); }
function loadFavorites() {
    try {
        const raw = localStorage.getItem(favKey());
        state.favorites = new Set(raw ? JSON.parse(raw) : []);
    } catch { state.favorites = new Set(); }
}
function saveFavorites() {
    try { localStorage.setItem(favKey(), JSON.stringify([...state.favorites])); }
    catch {}
}
function loadCollapsedGroups() {
    try {
        const raw = localStorage.getItem(collapseKey());
        state.collapsed_groups = new Set(raw ? JSON.parse(raw) : []);
    } catch { state.collapsed_groups = new Set(); }
}
function saveCollapsedGroups() {
    try { localStorage.setItem(collapseKey(), JSON.stringify([...state.collapsed_groups])); }
    catch {}
}
function togglePin(botId) {
    if (state.favorites.has(botId)) state.favorites.delete(botId);
    else state.favorites.add(botId);
    saveFavorites();
    renderBotGroups();
}

// Server-side roster toggle (writes to bot_raid_roster). Persists across
// devices and shows up in the game's ^raidcreate command.
async function toggleRaidRoster(botId) {
    const inRoster = state.raid_roster.has(botId);
    const action = inRoster ? 'remove' : 'add';
    // Optimistic update so the badge flips immediately.
    if (inRoster) state.raid_roster.delete(botId);
    else state.raid_roster.add(botId);
    // Also mirror into the cached bot row so any re-render sees the new state.
    const bot = state.bots.find(b => b.id === botId);
    if (bot) bot.in_raid_roster = !inRoster;
    renderBotGroups();
    try {
        await api('roster.php', { method: 'POST', body: { bot_id: botId, action } });
    } catch (e) {
        // Roll back and warn.
        if (inRoster) state.raid_roster.add(botId);
        else state.raid_roster.delete(botId);
        if (bot) bot.in_raid_roster = inRoster;
        renderBotGroups();
        toast(e.message, 'error');
    }
}
// --- Contracts (^epic, ^ring, ^shawl) ---------------------------------
// Read-only, worded like ^epic list. A bot works on its errands only while it
// is camped; the API has already counted the time up to now.
const CONTRACT_NAME = { epic: 'Epic', ring: '10th ring', shawl: 'Prayer shawl' };
const EPIC_STATE_LABEL = { done: 'earned', errands: 'on errands', ready: 'awaiting a fight', killed: 'can finish', trip: 'away to finish' };

function epicOf(bot) { return (bot.contracts || []).find(c => c.kind === 'epic') || null; }
// Never 100: only the bot itself can say that its errands are over.
function errandPercent(c) {
    return c.total_seconds ? Math.min(99, Math.floor(100 * c.done_seconds / c.total_seconds)) : 99;
}
// Both are free time that runs while the bot is camped.
function isAway(c) { return c.state === 'errands' || c.state === 'trip'; }
function errandsOver(c) { return c.done_seconds >= c.total_seconds; }

function campedTime(seconds) {
    const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
    if (seconds < 7200) return plural(Math.ceil(seconds / 60), 'minute');
    const hours = Math.ceil(seconds / 3600);
    if (hours < 48) return plural(hours, 'hour');
    return plural(Math.floor(hours / 24), 'day') + (hours % 24 ? ` ${plural(hours % 24, 'hour')}` : '');
}

function contractText(c) {
    switch (c.state) {
        case 'errands':
            return errandsOver(c) ? 'errands done; call the bot in game to hear the rest'
                : `on errands, ${errandPercent(c)}% done, about ${campedTime(c.total_seconds - c.done_seconds)} of camped time to go`;
        case 'trip':
            return errandsOver(c) ? 'back from its trip; call the bot in game to get its epic'
                : `away to finish${c.turnin ? ` with ${c.turnin}` : ''}: ${errandPercent(c)}% done, about ${campedTime(c.total_seconds - c.done_seconds)} of camped time to go`;
        case 'ready':
            if (c.kind === 'ring') return 'needs its war: ^ring summon at Sentry Badain';
            return c.boss ? `needs ${c.boss}, in ${c.zone}` + (c.summon ? ` (^${c.kind} summon)` : '') : 'waits for its fight';
        case 'killed':
            return c.turnin ? `can finish. Go to ${c.turnin}, then ^${c.kind} finish` : `can finish: ^${c.kind} finish`;
        default:
            return contractItems(c).map(i => i.Name).join(' and ') || 'earned';
    }
}
function contractItems(c) {
    return (c.item_ids || []).map(id => state.contract_items[id]).filter(Boolean);
}

// Roster row: a ring around the face that fills while the epic is earned...
function epicRing(bot) {
    const c = epicOf(bot);
    if (!c) return { klass: '', attrs: '' };
    // At least a sliver, so that a bot that has just left can be told from one without a contract.
    const fill = isAway(c) ? ` style="--epic: ${Math.max(5, errandPercent(c))}%"` : '';
    return { klass: `epic-ring epic-${c.state}`, attrs: `${fill} title="${escapeHtml('Epic: ' + contractText(c))}"` };
}
// ...and a word on the first contract that is still open. Finished ones stay quiet.
function contractNote(bot) {
    const c = (bot.contracts || []).find(x => x.state !== 'done');
    if (!c) return '';
    const word = c.state === 'errands' ? (errandsOver(c) ? 'errands done' : `errands ${errandPercent(c)}%`)
               : c.state === 'trip' ? (errandsOver(c) ? 'back with its epic' : `away ${errandPercent(c)}%`)
               : c.state === 'ready' ? 'awaiting a fight' : 'can finish';
    const title = `${CONTRACT_NAME[c.kind]}: ${contractText(c)}`;
    return `<div class="contract-note ${c.state}" title="${escapeHtml(title)}">${c.kind === 'epic' ? '' : c.kind + ': '}${word}</div>`;
}

// Bot header: one line per contract, rewards with their item window on hover.
function renderContractLines(bot) {
    const host = document.getElementById('bot-contracts');
    host.innerHTML = '';
    for (const c of bot.contracts || []) {
        const items = c.state === 'done' ? contractItems(c) : [];
        const div = document.createElement('div');
        div.className = `contract-line ${c.state}`;
        const bar = isAway(c)
            ? `<span class="errand-bar"><span style="width: ${errandPercent(c)}%"></span></span>` : '';
        const text = items.length
            ? items.map((i, n) => `<span class="contract-item" data-item="${n}">${escapeHtml(i.Name)}</span>`).join(' and ')
            : escapeHtml(contractText(c));
        div.innerHTML = `<span class="contract-kind">${CONTRACT_NAME[c.kind]}</span>${bar}<span>${text}</span>`;
        div.querySelectorAll('.contract-item').forEach(el => {
            el.addEventListener('mouseenter', (ev) => showTooltip(ev, items[+el.dataset.item]));
            el.addEventListener('mouseleave', hideTooltip);
        });
        host.appendChild(div);
    }
}

// "Epics: 14 earned · 6 on errands". Each count shows only those bots.
function renderEpicsLine() {
    const el = document.getElementById('epics-line');
    const counts = {};
    for (const b of state.bots) {
        const c = epicOf(b);
        if (c) counts[c.state] = (counts[c.state] || 0) + 1;
    }
    const parts = Object.keys(EPIC_STATE_LABEL).filter(k => counts[k]).map(k => {
        const on = state.epic_filter === k;
        return `<button class="epic-filter ${on ? 'active' : ''}" data-epic-filter="${k}" aria-pressed="${on}"
                        title="${on ? 'Show every bot again' : 'Show only these bots'}">${counts[k]} ${EPIC_STATE_LABEL[k]}</button>`;
    });
    el.innerHTML = parts.length ? 'Epics: ' + parts.join(' · ') : '';
}
function toggleEpicFilter(key) {
    state.epic_filter = state.epic_filter === key ? null : key;
    renderEpicsLine();
    renderBotGroups();
}

function toggleGroupCollapse(role) {
    if (state.collapsed_groups.has(role)) state.collapsed_groups.delete(role);
    else state.collapsed_groups.add(role);
    saveCollapsedGroups();
    renderBotGroups();
}

function avatarHtml({ race, gender, face }, { self = false, klass = '', attrs = '' } = {}) {
    const src = facePath(race, gender, face);
    // onerror falls back to a generic Human face if the specific PNG is missing
    // (e.g. bots with face 0 or Drakkin variants not shipped by charbrowser).
    return `
        <span class="eq-avatar-stack ${self ? 'self' : ''} ${klass}"${attrs}>
            <span class="avatar-face" style="background-image: url('${src}');"
                  onerror="this.style.backgroundImage='url(${CHARBROWSER_ROOT}/faces/race_1_gender_0_face_1.png)'"></span>
            <span class="avatar-frame"></span>
        </span>`;
}

// --- API layer ---------------------------------------------------------
async function api(url, opts = {}) {
    const init = {
        method: opts.method || 'GET',
        credentials: 'same-origin',
        headers: { 'Accept': 'application/json' },
    };
    if (opts.body) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(opts.body);
    }
    const res = await fetch('api/' + url, init);
    let data;
    try { data = await res.json(); }
    catch (e) { throw new Error('Bad response from server (not JSON). Status ' + res.status); }
    if (!res.ok) {
        const msg = data.message || data.error || ('HTTP ' + res.status);
        const err = new Error(msg);
        err.data = data;
        err.status = res.status;
        throw err;
    }
    return data;
}

// --- Toast helpers -----------------------------------------------------
function toast(msg, kind = '') {
    const host = document.getElementById('toasts');
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity 0.3s'; }, 3200);
    setTimeout(() => { el.remove(); }, 3600);
}

// --- View switching ----------------------------------------------------
function showView(id) {
    document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'));
    document.getElementById(id).classList.remove('hidden');
}

// --- Boot --------------------------------------------------------------
async function boot() {
    try {
        const me = await api('me.php');
        if (!me.authenticated) return showLogin();
        state.account_id = me.account_id;
        if (me.character) {
            state.character = me.character;
            await enterMain();
        } else {
            await showCharacterSelect();
        }
    } catch (e) {
        console.error(e);
        showLogin();
    }
}

// --- Login view --------------------------------------------------------
function showLogin() {
    showView('view-login');
    document.getElementById('login-error').textContent = '';
    const form = document.getElementById('login-form');
    form.onsubmit = async (ev) => {
        ev.preventDefault();
        const acct = form.account.value.trim();
        const pass = form.password.value;
        form.querySelector('button').disabled = true;
        try {
            const r = await api('login.php', { method: 'POST', body: { account: acct, password: pass } });
            state.account_id = r.account_id;
            form.password.value = '';
            await showCharacterSelect();
        } catch (e) {
            document.getElementById('login-error').textContent = e.message;
        } finally {
            form.querySelector('button').disabled = false;
        }
    };
}

// --- Character select --------------------------------------------------
async function showCharacterSelect() {
    showView('view-characters');
    const list = document.getElementById('character-list');
    list.innerHTML = '<li class="dim">Consulting the ledger…</li>';
    try {
        const { characters } = await api('characters.php');
        if (!characters.length) {
            list.innerHTML = '<li class="dim">No characters found on this account.</li>';
            return;
        }
        list.innerHTML = '';
        for (const c of characters) {
            const li = document.createElement('li');
            li.innerHTML = `
                ${avatarHtml(c, { self: true })}
                <div class="char-info">
                    <div class="char-title">${escapeHtml(c.name)}</div>
                    <div class="char-sub">Level ${c.level} ${escapeHtml(c.race_name)} ${escapeHtml(c.class_name)}</div>
                </div>
                <div class="dim">›</div>
            `;
            li.addEventListener('click', () => selectCharacter(c));
            list.appendChild(li);
        }
    } catch (e) {
        list.innerHTML = `<li class="error">${escapeHtml(e.message)}</li>`;
    }
}

async function selectCharacter(c) {
    await api('select_character.php', { method: 'POST', body: { character_id: c.id } });
    state.character = c;
    await enterMain();
}

// --- Main view ---------------------------------------------------------
async function enterMain() {
    showView('view-main');
    document.getElementById('char-name').textContent = state.character.name;
    document.getElementById('char-title').textContent =
        `Level ${state.character.level} ${state.character.race_name || raceName(state.character.race)} ${state.character.class_name || className(state.character.class)}`;
    document.getElementById('char-avatar-host').innerHTML =
        avatarHtml(state.character, { self: true });

    await loadBots();
}

async function loadBots() {
    const groups = document.getElementById('bot-groups');
    const empty = document.getElementById('bot-empty');
    groups.innerHTML = '<div class="dim" style="padding:12px;">Summoning roster…</div>';
    try {
        const { bots, tactics, contract_items } = await api('bots.php');
        state.bots = bots;
        state.tactics = tactics;
        state.contract_items = contract_items || {};
        renderTacticsLine();
        renderEpicsLine();
        if (!bots.length) {
            groups.innerHTML = '';
            empty.classList.remove('hidden');
            return;
        }
        empty.classList.add('hidden');
        loadFavorites();
        loadCollapsedGroups();
        // Seed the raid_roster set from the flag on each bot row.
        state.raid_roster = new Set(bots.filter(b => b.in_raid_roster).map(b => b.id));
        renderBotGroups();
    } catch (e) {
        groups.innerHTML = `<div class="error">${escapeHtml(e.message)}</div>`;
    }
}

// Saved ^tactics overrides, read-only: they are changed in game.
function renderTacticsLine() {
    const el = document.getElementById('tactics-line');
    const t = state.tactics;
    if (!t) {
        el.textContent = 'Tactics: automatic (no ^tactics overrides saved).';
        return;
    }
    if (!t.enabled) {
        el.textContent = 'Tactics: off (^tactics on to restore).';
        return;
    }
    const parts = [
        `main tank ${t.main_tank || 'auto'}`,
        `CH chain ${t.chain_ms ? (t.chain_ms / 1000).toFixed(1) + 's' : 'auto'}`,
        t.auto_pull ? `auto-pull on (${Math.round(t.pull_radius || 250)} around camp)` : 'auto-pull off',
    ];
    el.textContent = 'Tactics: ' + parts.join(' · ') + '.';
}

function botRowHtml(b) {
    const pinned   = state.favorites.has(b.id);
    const inRoster = state.raid_roster.has(b.id);
    const classes = [];
    if (pinned)   classes.push('pinned');
    if (inRoster) classes.push('in-roster');
    return `
        <li data-bot-id="${b.id}" class="${classes.join(' ')}">
            <div class="row-badges">
                <button class="pin-btn" data-action="pin" data-bot-id="${b.id}"
                        title="${pinned ? 'Unpin from favorites' : 'Pin to favorites'}">${pinned ? '★' : '☆'}</button>
                <button class="roster-btn" data-action="roster" data-bot-id="${b.id}"
                        title="${inRoster ? 'Remove from raid roster (^raidcreate)' : 'Add to raid roster (^raidcreate)'}">R</button>
            </div>
            ${avatarHtml(b, epicRing(b))}
            <div class="bot-info">
                <div class="bot-name">${classMonogramHtml(b.class)}<span>${escapeHtml(b.name)}</span></div>
                <div class="bot-meta">Lv ${b.level} ${escapeHtml(b.race_name)}${contractNote(b)}</div>
            </div>
        </li>`;
}

function botComparator(mode) {
    const byName = (a, b) => a.name.localeCompare(b.name);
    switch (mode) {
        case 'level_asc': return (a, b) => (a.level - b.level) || byName(a, b);
        case 'name_asc':  return byName;
        case 'level_desc':
        default:          return (a, b) => (b.level - a.level) || byName(a, b);
    }
}

function renderBotGroups() {
    const host = document.getElementById('bot-groups');
    host.innerHTML = '';

    const q = state.roster_search.trim().toLowerCase();
    const cmp = botComparator(state.roster_sort);
    // Apply search first, then bucket.
    const matching = state.bots.filter(b => (!q || b.name.toLowerCase().includes(q)) &&
                                            (!state.epic_filter || epicOf(b)?.state === state.epic_filter));
    const raidCount = state.raid_roster.size;
    const raidBadge = raidCount ? ` · in raid ${raidCount}` : '';
    document.getElementById('roster-count').textContent =
        (q || state.epic_filter ? `(${matching.length} / ${state.bots.length})` : `(${state.bots.length})`) + raidBadge;

    // Favorites section -- only bots that (a) are pinned and (b) pass the search.
    const favBots = matching.filter(b => state.favorites.has(b.id)).sort(cmp);
    if (favBots.length) {
        host.appendChild(buildGroupSection('favorites', 'Favorites', favBots, true));
    }

    // Role groups.
    const buckets = {};
    for (const b of matching) {
        const role = classRole(b.class);
        (buckets[role] ||= []).push(b);
    }
    for (const role of ROLE_ORDER) {
        const list = (buckets[role] || []).sort(cmp);
        if (!list.length) continue;
        host.appendChild(buildGroupSection(role, ROLE_LABEL[role], list, false));
    }

    // Preserve active-highlight on the currently-selected bot after re-render.
    if (state.selected_bot) {
        const li = host.querySelector(`li[data-bot-id="${state.selected_bot.id}"]`);
        if (li) li.classList.add('active');
    }
}

function buildGroupSection(role, label, bots, isFavorites) {
    const collapsed = state.collapsed_groups.has(role);
    const sec = document.createElement('section');
    sec.className = 'bot-group' + (isFavorites ? ' favorites' : '') + (collapsed ? ' collapsed' : '');
    sec.dataset.role = role;
    sec.innerHTML = `
        <header class="bot-group-header" data-action="toggle-group" data-role="${role}">
            <span class="chevron">▾</span>
            <span class="role-name">${isFavorites ? '<span class="role-star">★</span> ' : ''}${label}</span>
            <span class="role-count">${bots.length}</span>
        </header>
        <ul class="bot-list">${bots.map(botRowHtml).join('')}</ul>`;
    // Wire clicks -- one delegated listener for all rows in the section.
    const ul = sec.querySelector('ul');
    ul.addEventListener('click', (ev) => {
        const pinBtn = ev.target.closest('[data-action="pin"]');
        if (pinBtn) {
            ev.stopPropagation();
            togglePin(+pinBtn.dataset.botId);
            return;
        }
        const rosterBtn = ev.target.closest('[data-action="roster"]');
        if (rosterBtn) {
            ev.stopPropagation();
            toggleRaidRoster(+rosterBtn.dataset.botId);
            return;
        }
        const li = ev.target.closest('li[data-bot-id]');
        if (!li) return;
        const bot = state.bots.find(b => b.id === +li.dataset.botId);
        if (bot) selectBot(bot);
    });
    return sec;
}

async function selectBot(b) {
    state.selected_bot = b;
    document.querySelectorAll('.bot-list li').forEach(li => li.classList.toggle('active', +li.dataset.botId === b.id));
    document.getElementById('detail-placeholder').classList.add('hidden');
    document.getElementById('detail-content').classList.remove('hidden');
    // Rebuild the header so the avatar slot is refreshed with this bot's face.
    const header = document.querySelector('.bot-header > div:first-child');
    header.innerHTML = `
        ${avatarHtml(b)}
        <div>
            <h2 id="bot-name">${escapeHtml(b.name)}</h2>
            <p class="dim" id="bot-subtitle">Level ${b.level} ${escapeHtml(b.race_name)} ${escapeHtml(b.class_name)}</p>
            <div id="bot-contracts"></div>
        </div>`;
    renderContractLines(b);
    setTab(state.active_tab);
}

function setTab(tab) {
    state.active_tab = tab;
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
    document.getElementById('tab-equipment').classList.toggle('hidden', tab !== 'equipment');
    document.getElementById('tab-spells').classList.toggle('hidden', tab !== 'spells');
    if (tab === 'equipment') loadEquipmentTab();
    else if (tab === 'spells') loadSpellsTab();
}

// --- Equipment tab -----------------------------------------------------
async function loadEquipmentTab() {
    if (!state.selected_bot) return;
    await Promise.all([loadBotEquipment(), loadPlayerInventory()]);
    renderPaperdoll();
    renderVault();
    renderPlayerInventory();
}

async function loadBotEquipment() {
    const { equipment, vault, vault_available, items_by_id } =
        await api(`bot_inventory.php?bot_id=${state.selected_bot.id}`);
    state.bot_equipment = equipment;
    state.bot_vault = vault || [];
    state.vault_available = !!vault_available;
    state.bot_items = items_by_id;
    if (!state.bot_vault.some(v => v.vault_id === state.vault_selected)) state.vault_selected = null;
}

// Bot-bound gear the bot is not wearing. It never goes to a player; pick an
// item, then a highlighted paperdoll slot, to put it back on (^vaultequip).
function renderVault() {
    const host = document.getElementById('bot-vault');
    const count = document.getElementById('vault-count');
    host.innerHTML = '';
    if (!state.vault_available) {
        count.textContent = '';
        host.innerHTML = '<div class="dim vault-empty">The bot vault is not set up on this server ' +
            '(2026_10_20_bots_bot_vault.sql). Bot-bound gear stays on the bot.</div>';
        return;
    }
    count.textContent = `(${state.bot_vault.length})`;
    if (!state.bot_vault.length) {
        host.innerHTML = '<div class="dim vault-empty">Empty. Bot-bound gear you take off lands here.</div>';
        return;
    }
    for (const v of state.bot_vault) {
        const item = state.bot_items[v.item_id];
        const div = document.createElement('div');
        div.className = 'inv-item' + (state.vault_selected === v.vault_id ? ' selected' : '');
        div.innerHTML = `
            <div class="eq-icon-wrap">${item ? itemIconHtml(item) : ''}</div>
            <div class="item-info">
                <div class="item-name">${escapeHtml(item ? item.Name : 'Item #' + v.item_id)}</div>
                <div class="item-meta">vault #${v.vault_id}</div>
            </div>`;
        if (item) {
            div.addEventListener('mouseenter', (ev) => showTooltip(ev, item, state.selected_bot));
            div.addEventListener('mouseleave', hideTooltip);
        }
        div.addEventListener('click', () => onVaultClick(v, item));
        host.appendChild(div);
    }
}

function onVaultClick(v, item) {
    if (!item) return;
    state.equipment_selected_source = null;
    if (state.vault_selected === v.vault_id) {
        state.vault_selected = null;
    } else if (suggestSlot(item) === null) {
        toast(`${item.Name} cannot be equipped by ${state.selected_bot.name}.`, 'error');
        state.vault_selected = null;
    } else {
        state.vault_selected = v.vault_id;
        toast(`Selected ${item.Name} from the vault. Click a highlighted slot to put it back on.`, 'success');
    }
    renderVault();
    renderPlayerInventory();
    highlightPaperdollForItem();
}

// One line per item an equip pushed off the bot.
function toastMoves(moves) {
    for (const m of moves || []) {
        const item = state.bot_items[m.item_id];
        const name = item ? item.Name : 'An item';
        if (m.to === 'vault') toast(`${name} went into ${state.selected_bot.name}'s vault.`, 'success');
        else toast(`${name} came back to your bags.`, 'success');
    }
}

async function loadPlayerInventory() {
    const { items, items_by_id } = await api('player_inventory.php');
    state.player_items = items;
    state.player_items_by_id = items_by_id;
    // Merge into one big items pool for tooltip / paperdoll lookups.
    Object.assign(state.bot_items, items_by_id);
}

function renderPaperdoll() {
    const pd = document.getElementById('bot-paperdoll');
    const equippedBySlot = {};
    for (const e of state.bot_equipment) equippedBySlot[e.slot] = e;

    // ALL 23 equipment slots, in slotid order. Grid areas from CSS take care
    // of visual placement -- we just have to emit one div per slot plus the
    // central avatar cell.
    pd.innerHTML = '';
    for (let slotId = 0; slotId <= 22; slotId++) {
        const eq = equippedBySlot[slotId];
        const item = eq ? state.bot_items[eq.item_id] : null;
        const div = document.createElement('div');
        div.className = `slot eq-slot-${slotId}` + (eq ? '' : ' empty');
        div.dataset.slotId = slotId;
        const label = EQUIP_LABEL[slotId] || '';
        const innerCls = 'slot-inner' + (item ? '' : ` slot-silhouette slot-silhouette-${slotId}`);
        const iconStyle = item ? itemIconStyle(item.icon) : '';
        div.innerHTML = `
            <div class="${innerCls}"
                 title="${item ? escapeHtml(item.Name) : label}"
                 ${iconStyle ? `style="${iconStyle}"` : ''}>
            </div>
            <span class="slot-label">${label}</span>
            ${eq && eq.no_drop ? '<span class="nodrop-badge">nd</span>' : ''}
            ${eq ? (eq.gift
                ? '<span class="owner-badge gift" title="Your gift: comes back to you when taken off">yours</span>'
                : '<span class="owner-badge bound" title="Bot-bound: goes to the bot\'s vault when taken off">bound</span>') : ''}`;
        if (item) {
            div.addEventListener('mouseenter', (ev) => showTooltip(ev, item));
            div.addEventListener('mouseleave', hideTooltip);
        }
        div.addEventListener('click', () => onPaperdollClick(slotId));
        pd.appendChild(div);
    }
    // Central avatar cell -- lives inside the grid area "av".
    const av = document.createElement('div');
    av.className = 'eq-avatar';
    av.innerHTML = state.selected_bot ? avatarHtml(state.selected_bot) : '';
    pd.appendChild(av);
}

function renderPlayerInventory() {
    const host = document.getElementById('player-inventory');
    const filter = state.active_inv_tab;

    // "Worn" gets the paperdoll treatment so it mirrors the bot column and
    // reads as a character-sheet rather than a pile of bag rows.
    if (filter === 'worn') {
        const worn = state.player_items.filter(i => i.location === 'worn');
        document.getElementById('inv-count').textContent = `(${worn.length})`;
        renderPlayerPaperdoll(host, worn);
        return;
    }

    // Bags / bank keep the icon-grid.
    host.className = 'inventory-grid';
    let filtered;
    if (filter === 'general') filtered = state.player_items.filter(i => i.location === 'general' || i.location === 'bag' || i.location === 'cursor');
    else if (filter === 'bank') filtered = state.player_items.filter(i => i.location === 'bank' || i.location === 'bank_bag' || i.location === 'shared_bank');
    else filtered = state.player_items;

    document.getElementById('inv-count').textContent = `(${filtered.length})`;

    host.innerHTML = '';
    if (!filtered.length) {
        host.innerHTML = '<div class="dim" style="grid-column: 1/-1; text-align:center; padding:20px;">Nothing here.</div>';
        return;
    }
    for (const inv of filtered) {
        const item = state.player_items_by_id[inv.item_id];
        if (!item) continue;
        const div = document.createElement('div');
        div.className = 'inv-item' + (inv.no_drop ? ' nodrop' : '');
        if (state.equipment_selected_source === inv.slot) div.classList.add('selected');
        const slotLabel = inv.location === 'worn' ? (equipSlotLabel(inv.slot) || 'worn') :
                          inv.location === 'bag' ? `bag → ${inv.parent_slot}` :
                          inv.location === 'general' ? `bag ${inv.slot - 22}` :
                          inv.location === 'bank' ? `bank ${inv.slot - 1999}` :
                          inv.location;
        div.innerHTML = `
            <div class="eq-icon-wrap">${itemIconHtml(item)}</div>
            <div class="item-info">
                <div class="item-name">${escapeHtml(item.Name)}</div>
                <div class="item-meta">${slotLabel}</div>
            </div>
        `;
        div.addEventListener('mouseenter', (ev) => showTooltip(ev, item, state.selected_bot));
        div.addEventListener('mouseleave', hideTooltip);
        div.addEventListener('click', () => onInventoryClick(inv, item));
        host.appendChild(div);
    }
}

// Renders the player's worn equipment as a paperdoll matching the bot side.
// Click on an occupied slot = same as clicking that inv-item row (source
// select for equip). Click on an empty slot is a no-op.
function renderPlayerPaperdoll(host, wornItems) {
    host.className = 'eq-paperdoll player-paperdoll';
    host.innerHTML = '';
    const bySlot = {};
    for (const w of wornItems) bySlot[w.slot] = w;

    for (let slotId = 0; slotId <= 22; slotId++) {
        const inv = bySlot[slotId];
        const item = inv ? state.player_items_by_id[inv.item_id] : null;
        const div = document.createElement('div');
        div.className = `slot eq-slot-${slotId}` + (inv ? '' : ' empty');
        if (inv && state.equipment_selected_source === inv.slot) div.classList.add('selected');
        const label = EQUIP_LABEL[slotId] || '';
        const innerCls = 'slot-inner' + (item ? '' : ` slot-silhouette slot-silhouette-${slotId}`);
        const iconStyle = item ? itemIconStyle(item.icon) : '';
        div.innerHTML = `
            <div class="${innerCls}"
                 title="${item ? escapeHtml(item.Name) : label}"
                 ${iconStyle ? `style="${iconStyle}"` : ''}>
            </div>
            <span class="slot-label">${label}</span>
            ${inv && inv.no_drop ? '<span class="nodrop-badge">nd</span>' : ''}`;
        if (item) {
            div.addEventListener('mouseenter', (ev) => showTooltip(ev, item, state.selected_bot));
            div.addEventListener('mouseleave', hideTooltip);
            div.addEventListener('click', () => onInventoryClick(inv, item));
        }
        host.appendChild(div);
    }
    // Character avatar in the middle -- mirrors the bot paperdoll layout.
    const av = document.createElement('div');
    av.className = 'eq-avatar';
    av.innerHTML = state.character ? avatarHtml(state.character, { self: true }) : '';
    host.appendChild(av);
}

function onInventoryClick(inv, item) {
    if (!state.selected_bot) return;
    if (inv.no_drop) {
        toast('That item is no-drop; it cannot be handed to a bot.', 'error');
        return;
    }
    // Two-click flow: first click selects the source, second click on a bot
    // slot equips. Second click on the same item cancels.
    if (state.vault_selected !== null) {
        state.vault_selected = null;
        renderVault();
    }
    if (state.equipment_selected_source === inv.slot) {
        state.equipment_selected_source = null;
    } else {
        state.equipment_selected_source = inv.slot;
        const suggested = suggestSlot(item);
        if (suggested !== null) {
            toast(`Selected ${item.Name}. Click a highlighted slot on the paperdoll to equip it.`, 'success');
        } else {
            toast(`${item.Name} cannot be equipped by ${state.selected_bot.name}.`, 'error');
            state.equipment_selected_source = null;
        }
    }
    renderPlayerInventory();
    highlightPaperdollForItem();
}

function suggestSlot(item) {
    const slots = +item.slots;
    for (let i = 0; i <= 22; i++) {
        if (slots & (1 << i)) {
            if (!itemAllowsBot(item)) return null;
            return i;
        }
    }
    return null;
}

function itemAllowsBot(item) {
    if (!state.selected_bot) return false;
    const cls = +state.selected_bot.class;
    if (cls >= 1 && cls <= 16 && !(item.classes & (1 << (cls - 1)))) return false;
    const raceBit = baseRaceBit(+state.selected_bot.race);
    if (raceBit === null || !(item.races & (1 << raceBit))) return false;
    return true;
}

function highlightPaperdollForItem() {
    const source = state.equipment_selected_source;
    // Only the BOT paperdoll should glow -- your own paperdoll is the
    // source and clicking a slot there would be confusing.
    document.querySelectorAll('#bot-paperdoll .slot').forEach(el => {
        el.classList.remove('highlight-target');
    });
    let item = null;
    if (state.vault_selected !== null) {
        const v = state.bot_vault.find(x => x.vault_id === state.vault_selected);
        item = v ? state.bot_items[v.item_id] : null;
    } else if (source !== null) {
        const inv = state.player_items.find(i => i.slot === source);
        item = inv ? state.player_items_by_id[inv.item_id] : null;
    }
    if (!item) return;
    for (let i = 0; i <= 22; i++) {
        if (item.slots & (1 << i)) {
            const el = document.querySelector(`#bot-paperdoll .slot[data-slot-id="${i}"]`);
            if (el) el.classList.add('highlight-target');
        }
    }
}

async function onPaperdollClick(slotId) {
    if (state.vault_selected !== null) {
        // ^vaultequip flow.
        try {
            const r = await api('bot_inventory.php', {
                method: 'POST',
                body: {
                    bot_id: state.selected_bot.id,
                    action: 'vault_equip',
                    vault_id: state.vault_selected,
                    target_slot: slotId,
                }
            });
            toast('Equipped from the vault.', 'success');
            toastMoves(r.moves);
            state.vault_selected = null;
            await loadEquipmentTab();
        } catch (e) { toast(e.message, 'error'); }
        return;
    }
    if (state.equipment_selected_source === null) {
        // Unequip flow: an owner gift goes back to your bags, bot-bound gear
        // into the bot's vault (it never reaches a player).
        const eq = state.bot_equipment.find(e => e.slot === slotId);
        if (!eq || !eq.item_id) return;
        const item = state.bot_items[eq.item_id];
        const name = item ? item.Name : 'this item';
        const question = eq.gift
            ? `Return ${name} to your bags?`
            : `${name} is bot-bound: it can't go to a player. Put it in ${state.selected_bot.name}'s vault?`;
        if (!confirm(question)) return;
        try {
            const r = await api('bot_inventory.php', {
                method: 'POST',
                body: { bot_id: state.selected_bot.id, action: 'unequip', bot_slot: slotId }
            });
            toast(r.to === 'vault' ? `Put in ${state.selected_bot.name}'s vault.` : 'Returned to your bags.', 'success');
            await loadEquipmentTab();
        } catch (e) { toast(e.message, 'error'); }
        return;
    }
    // Equip flow.
    try {
        const r = await api('bot_inventory.php', {
            method: 'POST',
            body: {
                bot_id: state.selected_bot.id,
                action: 'equip',
                source_slot: state.equipment_selected_source,
                target_slot: slotId,
            }
        });
        toast('Equipped.', 'success');
        toastMoves(r.moves);
        state.equipment_selected_source = null;
        await loadEquipmentTab();
    } catch (e) {
        toast(e.message, 'error');
    }
}

// --- Spells tab --------------------------------------------------------
async function loadSpellsTab() {
    if (!state.selected_bot) return;
    const list = document.getElementById('spell-list');
    list.innerHTML = '<div class="dim" style="text-align:center; padding:20px;">Turning the pages…</div>';
    try {
        const { spells } = await api(`bot_spells.php?bot_id=${state.selected_bot.id}`);
        state.spells = spells;
        renderSpells();
    } catch (e) {
        list.innerHTML = `<div class="error">${escapeHtml(e.message)}</div>`;
    }
}

function renderSpells() {
    const list = document.getElementById('spell-list');
    const q = state.spell_filter.trim().toLowerCase();
    const hiddenInactive = state.show_inactive ? 0 : state.spells.filter(s => s.inactive).length;
    document.getElementById('spell-inactive-count').textContent = hiddenInactive ? `(${hiddenInactive} hidden)` : '';
    const shown = state.spells.filter(s => {
        if (s.inactive && !state.show_inactive) return false;
        if (state.only_overrides && !s.override) return false;
        if (q && !s.spell_name.toLowerCase().includes(q)) return false;
        return true;
    });
    shown.sort(spellComparator(state.spell_sort));

    if (!shown.length) {
        list.innerHTML = '<div class="dim" style="text-align:center; padding:20px;">No spells match.</div>';
        return;
    }

    list.innerHTML = '';
    for (const s of shown) {
        const row = document.createElement('div');
        row.className = 'spell-row' + (s.is_enabled ? '' : ' disabled') + (s.override ? ' override' : '') +
                        (s.inactive ? ' inactive' : '');
        const levelLabel = levelRangeLabel(s.min_level, s.max_level);
        const typeLabel = spellTypeLabel(s.type);
        const inactiveTag = s.inactive ? `<span class="spell-inactive-tag" title="${escapeHtml(SPELL_INACTIVE_TITLE[s.inactive] || '')}">${escapeHtml(SPELL_INACTIVE_LABEL[s.inactive] || 'never cast')}</span>` : '';
        row.innerHTML = `
            <div class="spell-level" title="Levels ${s.min_level}–${s.max_level || '?'}">${levelLabel}</div>
            <div>
                <div class="spell-name">${escapeHtml(s.spell_name)}</div>
                <div class="spell-meta">
                    <span class="spell-type-tag">${escapeHtml(typeLabel)}</span>
                    ${inactiveTag}
                    <span>mana ${s.manacost}</span>
                    <span>recast ${(s.recast_delay/1000).toFixed(1)}s</span>
                </div>
            </div>
            <label class="toggle" title="Enable / disable">
                <input type="checkbox" ${s.is_enabled ? 'checked' : ''} data-field="is_enabled">
                on
            </label>
            <div>
                <span class="field-label">prio</span>
                <input type="number" value="${s.priority}" step="1" data-field="priority">
            </div>
            <div>
                <span class="field-label">HP%</span>
                <input type="number" value="${s.min_hp}" min="0" max="100" data-field="min_hp">
                –
                <input type="number" value="${s.max_hp}" min="0" max="100" data-field="max_hp">
            </div>
            <button class="reset-btn" ${s.override ? '' : 'disabled'} title="Remove custom setting">reset</button>
        `;

        // Debounced save-on-change.
        const inputs = row.querySelectorAll('input');
        let pending = null;
        const commit = () => {
            const payload = {
                bot_id: state.selected_bot.id,
                spell_id: s.spell_id,
                action: 'update',
                is_enabled: row.querySelector('[data-field="is_enabled"]').checked ? 1 : 0,
                priority:   +row.querySelector('[data-field="priority"]').value,
                min_hp:     +row.querySelector('[data-field="min_hp"]').value,
                max_hp:     +row.querySelector('[data-field="max_hp"]').value,
            };
            api('bot_spells.php', { method: 'POST', body: payload })
                .then(() => {
                    // Refresh internal state so override/reset reflect immediately.
                    s.override = { priority: payload.priority, min_hp: payload.min_hp,
                                   max_hp: payload.max_hp, is_enabled: payload.is_enabled };
                    Object.assign(s, payload);
                    row.classList.add('override');
                    row.classList.toggle('disabled', !payload.is_enabled);
                    row.querySelector('.reset-btn').disabled = false;
                })
                .catch(e => toast(e.message, 'error'));
        };
        inputs.forEach(inp => {
            inp.addEventListener('change', () => {
                clearTimeout(pending);
                pending = setTimeout(commit, 250);
            });
        });

        row.querySelector('.reset-btn').addEventListener('click', async () => {
            try {
                await api('bot_spells.php', {
                    method: 'POST',
                    body: { bot_id: state.selected_bot.id, spell_id: s.spell_id, action: 'reset' }
                });
                toast(`${s.spell_name} restored to default.`, 'success');
                loadSpellsTab();
            } catch (e) { toast(e.message, 'error'); }
        });

        list.appendChild(row);
    }
}

// Bit-position -> label. Mirrors SpellType_* in Server/common/spdat.h.
// bot_spells_entries.type is stored as a bitmask; usually one bit is set,
// but decoder handles combinations too.
const SPELL_TYPE_LABELS = [
    'Nuke','Heal','Root','Buff','Escape','Pet','Lifetap','Snare','DOT',
    'Dispel','InCombat Buff','Mez','Charm','Slow','Debuff','Cure',
    'Resurrect','Hate Redux','InCombat Song','OOC Song','PreCombat Buff',
    'PreCombat Song','Twitch',
];
function spellTypeLabel(mask) {
    const m = +mask;
    if (!m) return 'Untyped';
    const parts = [];
    for (let i = 0; i < SPELL_TYPE_LABELS.length; i++) {
        if (m & (1 << i)) parts.push(SPELL_TYPE_LABELS[i]);
    }
    // Unknown bits (future engine additions): show as trailing hex flag.
    const knownMask = (1 << SPELL_TYPE_LABELS.length) - 1;
    const extra = m & ~knownMask;
    if (extra) parts.push('0x' + extra.toString(16));
    return parts.join(' / ') || 'Untyped';
}
// Why the server never loads a bot_spells_entries row (Bot::AI_AddBotSpells).
const SPELL_INACTIVE_LABEL = {
    out_of_era: 'never cast: out of era',
    outgrown:   'never cast: outgrown',
};
const SPELL_INACTIVE_TITLE = {
    out_of_era: 'Spell id past 2010: the v29c client has no such spell, so bots skip it.',
    outgrown:   'The bot is above this entry\'s max level; a later rank replaces it.',
};
function levelRangeLabel(min, max) {
    if (!max || max >= 255 || max === min) return `L${min}`;
    return `L${min}–${max}`; // en-dash
}

function spellComparator(mode) {
    const byName = (a, b) => a.spell_name.localeCompare(b.spell_name);
    switch (mode) {
        case 'level_desc':
            return (a, b) => (b.min_level - a.min_level) || byName(a, b);
        case 'name_asc':
            return byName;
        case 'type_priority':
            return (a, b) => (a.type - b.type) || (a.priority - b.priority) || byName(a, b);
        case 'level_asc':
        default:
            return (a, b) => (a.min_level - b.min_level) || byName(a, b);
    }
}

// --- Tooltip -----------------------------------------------------------
const tooltipEl = document.getElementById('tooltip');
function showTooltip(ev, item, bot = null) {
    const iconHtml = itemIconHtml(item);
    const body = itemWindowLines(item);

    let botWarning = '';
    if (bot) {
        if (!itemAllowsBot(item)) {
            botWarning = `Cannot be used by ${bot.name} (${bot.race_name} ${bot.class_name}).`;
        }
    }

    tooltipEl.innerHTML = `
        ${iconHtml ? `<div class="t-icon-row">${iconHtml}<span class="t-name">${escapeHtml(item.Name)}</span></div>`
                   : `<span class="t-name">${escapeHtml(item.Name)}</span>`}
        ${body.map(([cls, text]) => `<div class="${cls}">${escapeHtml(text)}</div>`).join('')}
        ${botWarning ? `<div class="t-warn">${botWarning}</div>` : ''}
    `;
    tooltipEl.classList.remove('hidden');
    positionTooltip(ev);
    document.addEventListener('mousemove', positionTooltip);
}

// The item window, line by line, as the 2001 client (and the P99 wiki's item
// box) lays it out:
//   MAGIC ITEM LORE ITEM NO DROP / Slot / Skill + Atk Delay / DMG + AC /
//   stats + HP + MANA / SV resists / Effect / WT + Size / Class / Race
// plus a line for the columns the server applies (Mob::AddItemBonuses) that
// that window never showed: Attack, HP Regen, Damage Shield... This database
// often stores a classic worn spell that way (Aura of Battle = regen 2 +
// attack 10), so this line is the only place those bonuses show.
// Returns [cssClass, text] pairs.
function itemWindowLines(item) {
    const out = [];
    const line = (cls, parts) => { parts = parts.filter(Boolean); if (parts.length) out.push([cls, parts.join(' ')]); };
    const signed = v => (v > 0 ? '+' : '') + v;
    const stat = (label, v) => (+v ? `${label}: ${signed(+v)}` : '');

    line('t-flags', [
        +item.magic ? 'MAGIC ITEM' : '',
        +item.loregroup ? 'LORE ITEM' : '',
        +item.nodrop === 0 ? 'NO DROP' : '',
        +item.norent === 0 ? 'NO RENT' : '',
    ]);

    const slotBits = +item.slots;
    const slotNames = [];
    for (let i = 0; i <= 22; i++) {
        if (slotBits & (1 << i)) slotNames.push((EQUIP_LABEL[i] || ('slot' + i)).toUpperCase());
    }
    if (slotNames.length) line('t-line', [`Slot: ${slotNames.join(' ')}`]);

    const skill = WEAPON_SKILL_LABEL[+item.itemtype];
    if (skill && (+item.damage || +item.delay)) {
        line('t-line', [`Skill: ${skill}`, +item.delay ? `Atk Delay: ${item.delay}` : '',
                        +item.range ? `Range: ${item.range}` : '']);
    }

    const elem = +item.elemdmgamt ? `${ELEMENT_LABEL[+item.elemdmgtype] || 'Elemental'} DMG: ${item.elemdmgamt}` : '';
    const bane = +item.banedmgamt
        ? `Bane DMG: ${BODY_TYPE_LABEL[+item.banedmgbody] || ('body type ' + item.banedmgbody)} ${signed(+item.banedmgamt)}` : '';
    const baneRace = +item.banedmgraceamt
        ? `Bane DMG: ${raceName(+item.banedmgrace)} ${signed(+item.banedmgraceamt)}` : '';
    line('t-line', [+item.damage ? `DMG: ${item.damage}` : '', elem, bane, baneRace,
                    +item.backstabdmg ? `Backstab DMG: ${item.backstabdmg}` : '',
                    +item.ac ? `AC: ${item.ac}` : '']);

    line('t-line', [stat('STR', item.astr), stat('STA', item.asta), stat('AGI', item.aagi),
                    stat('DEX', item.adex), stat('WIS', item.awis), stat('INT', item.aint),
                    stat('CHA', item.acha), stat('HP', item.hp), stat('MANA', item.mana),
                    stat('END', item.endur)]);

    line('t-line', [stat('SV FIRE', item.fr), stat('SV DISEASE', item.dr), stat('SV COLD', item.cr),
                    stat('SV MAGIC', item.mr), stat('SV POISON', item.pr),
                    stat('SV CORRUPTION', item.svcorruption)]);

    line('t-effect', [+item.haste ? `Haste: +${item.haste}%` : '',
                      stat('Attack', item.attack), stat('HP Regen', item.regen),
                      stat('Mana Regen', item.manaregen), stat('End Regen', item.enduranceregen),
                      stat('Damage Shield', item.damageshield), stat('Spell Shield', item.spellshield),
                      stat('Shielding', item.shielding), stat('DoT Shielding', item.dotshielding),
                      stat('Avoidance', item.avoidance), stat('Accuracy', item.accuracy),
                      stat('Stun Resist', item.stunresist), stat('Strikethrough', item.strikethrough),
                      stat('Combat Effects', item.combateffects), stat('Heal Amount', item.healamt),
                      stat('Spell Damage', item.spelldmg), stat('Clairvoyance', item.clairvoyance),
                      stat('DS Mitigation', item.dsmitigation)]);

    if (+item.skillmodvalue) {
        line('t-effect', [`Skill Mod: ${SKILL_LABEL[+item.skillmodtype] || ('skill ' + item.skillmodtype)} ${signed(+item.skillmodvalue)}%`]);
    }
    if (+item.extradmgamt) {
        line('t-effect', [`${SKILL_LABEL[+item.extradmgskill] || ('skill ' + item.extradmgskill)} DMG: ${signed(+item.extradmgamt)}`]);
    }
    // bardvalue is in tenths: 10 = no change, 18 = 180% (Mob::GetInstrumentMod).
    if (+item.bardvalue && INSTRUMENT_LABEL[+item.bardtype]) {
        line('t-effect', [`${INSTRUMENT_LABEL[+item.bardtype]}: ${item.bardvalue * 10}%`]);
    }

    for (const e of itemEffectLines(item)) out.push(['t-effect', e]);

    if (+item.bagslots) {
        line('t-line', [+item.bagwr ? `Weight Reduction: ${item.bagwr}%` : '',
                        `Capacity: ${item.bagslots}`,
                        `Size Capacity: ${SIZE_LABEL[+item.bagsize] || item.bagsize}`]);
    }
    line('t-line', [`WT: ${(+item.weight / 10).toFixed(1)}`, `Size: ${SIZE_LABEL[+item.size] || item.size}`]);
    line('t-line', [+item.reqlevel ? `Required level: ${item.reqlevel}` : '',
                    +item.reclevel ? `Recommended level: ${item.reclevel}` : '']);

    const cls = classesFromMask(+item.classes);
    const races = racesFromMask(+item.races);
    const deities = deitiesFromMask(+item.deity);
    if (cls.length) line('t-restrict', [`Class: ${cls.join(' ')}`]);
    if (races.length) line('t-restrict', [`Race: ${races.join(' ')}`]);
    if (deities.length) line('t-restrict', [`Deity: ${deities.join(', ')}`]);
    return out;
}
// "Effect: X (Worn)" etc., as the item window words them. Ids are spell ids;
// the API resolves the names (worn_name, click_name, ...).
const CLICK_TYPE_LABEL = { 1: 'Any Slot', 3: 'Expendable', 4: 'Must Equip', 5: 'Any Slot' };
function itemEffectLines(item) {
    const out = [];
    const name = (id, n) => n || `Spell #${id}`;
    if (+item.worneffect > 0) {
        out.push(`Effect: ${name(item.worneffect, item.worn_name)} (Worn)`);
    }
    if (+item.clickeffect > 0) {
        const where = CLICK_TYPE_LABEL[+item.clicktype] || 'Click';
        const extra = [];
        if (+item.casttime) extra.push(`${(item.casttime / 1000).toFixed(1)}s cast`);
        if (+item.clicktype === 3 && +item.maxcharges > 0) extra.push(`${item.maxcharges} charges`);
        if (+item.clicklevel > 1) extra.push(`level ${item.clicklevel}`);
        out.push(`Effect: ${name(item.clickeffect, item.click_name)} (${where})` +
                 (extra.length ? ` · ${extra.join(', ')}` : ''));
    }
    if (+item.proceffect > 0) {
        out.push(`Effect: ${name(item.proceffect, item.proc_name)} (Combat)` +
                 (+item.procrate ? ` · rate ${100 + +item.procrate}%` : ''));
    }
    if (+item.focuseffect > 0) {
        out.push(`Focus: ${name(item.focuseffect, item.focus_name)}`);
    }
    if (+item.scrolleffect > 0) {
        out.push(`Spell: ${name(item.scrolleffect, item.scroll_name)}`);
    }
    return out;
}

function hideTooltip() {
    tooltipEl.classList.add('hidden');
    document.removeEventListener('mousemove', positionTooltip);
}
function positionTooltip(ev) {
    const pad = 14;
    let x = ev.clientX + pad;
    let y = ev.clientY + pad;
    const rect = tooltipEl.getBoundingClientRect();
    if (x + rect.width > window.innerWidth)  x = ev.clientX - rect.width - pad;
    if (y + rect.height > window.innerHeight) y = ev.clientY - rect.height - pad;
    tooltipEl.style.left = x + 'px';
    tooltipEl.style.top  = y + 'px';
}

// --- Constants for display ---------------------------------------------
const EQUIP_LABEL = {
    0:'Charm', 1:'L Ear', 2:'Head', 3:'Face', 4:'R Ear', 5:'Neck',
    6:'Shoulders', 7:'Arms', 8:'Back', 9:'L Wrist', 10:'R Wrist',
    11:'Range', 12:'Hands', 13:'Primary', 14:'Secondary', 15:'L Finger',
    16:'R Finger', 17:'Chest', 18:'Legs', 19:'Feet', 20:'Waist',
    21:'Power', 22:'Ammo',
};
function equipSlotLabel(s) { return EQUIP_LABEL[s]; }

const CLASS_NAMES = {
    1:'War', 2:'Cle', 3:'Pal', 4:'Rng', 5:'Shd', 6:'Dru', 7:'Mnk', 8:'Brd',
    9:'Rog', 10:'Sha', 11:'Nec', 12:'Wiz', 13:'Mag', 14:'Enc', 15:'Bst', 16:'Ber',
};
function className(c) { return CLASS_NAMES[c] || ('Class' + c); }
// The item window's own abbreviations ("Class: WAR CLR PAL", "Race: ALL").
const ITEM_CLASS_ABBR = ['WAR','CLR','PAL','RNG','SHD','DRU','MNK','BRD',
                         'ROG','SHM','NEC','WIZ','MAG','ENC','BST','BER'];
function classesFromMask(m) {
    const out = [];
    for (let i = 0; i < 16; i++) if (m & (1 << i)) out.push(ITEM_CLASS_ABBR[i]);
    return out.length === 16 ? ['ALL'] : out;
}

const RACE_ORDER = [
    [1,'Hum'], [2,'Bar'], [3,'Eru'], [4,'WEl'], [5,'HEl'], [6,'DEl'],
    [7,'HfE'], [8,'Dwf'], [9,'Trl'], [10,'Ogr'], [11,'Hlf'], [12,'Gnm'],
    [128,'Iks'], [130,'Vah'], [330,'Frg'], [522,'Drk'],
];
function raceName(r) { const row = RACE_ORDER.find(x => x[0] === r); return row ? row[1] : ('Race' + r); }
function baseRaceBit(race) {
    const idx = RACE_ORDER.findIndex(x => x[0] === race);
    return idx >= 0 ? idx : null;
}
// Same bit order as RACE_ORDER.
const ITEM_RACE_ABBR = ['HUM','BAR','ERU','ELF','HIE','DEF','HEF','DWF',
                        'TRL','OGR','HFL','GNM','IKS','VAH','FRG','DRK'];
function racesFromMask(m) {
    const out = [];
    for (let i = 0; i < RACE_ORDER.length; i++) if (m & (1 << i)) out.push(ITEM_RACE_ABBR[i]);
    return out.length === RACE_ORDER.length ? ['ALL'] : out;
}
// items.deity bits (common/deity.h Deity::Bitmask). Every bit set = no restriction.
const DEITY_BITS = [
    [1,'Agnostic'], [2,'Bertoxxulous'], [4,'Brell Serilis'], [8,'Cazic Thule'], [16,'Erollisi Marr'],
    [32,'Bristlebane'], [64,'Innoruuk'], [128,'Karana'], [256,'Mithaniel Marr'],
    [512,'Prexus'], [1024,'Quellious'], [2048,'Rallos Zek'], [4096,'Rodcet Nife'],
    [8192,'Solusek Ro'], [16384,'The Tribunal'], [32768,'Tunare'], [65536,'Veeshan'],
];
function deitiesFromMask(m) {
    const out = DEITY_BITS.filter(([bit]) => m & bit).map(([, n]) => n);
    return out.length === DEITY_BITS.length ? [] : out;
}

// Item window labels. Weapon skills by itemtype (common/item_data.h ItemType).
const WEAPON_SKILL_LABEL = {
    0:'1H Slashing', 1:'2H Slashing', 2:'Piercing', 3:'1H Blunt', 4:'2H Blunt',
    5:'Archery', 7:'Throwing', 19:'Throwing', 35:'2H Piercing', 45:'Hand to Hand',
};
const SIZE_LABEL = ['TINY', 'SMALL', 'MEDIUM', 'LARGE', 'GIANT'];
// elemdmgtype is a resist type (common/spdat.h RESISTTYPE).
const ELEMENT_LABEL = { 1:'Magic', 2:'Fire', 3:'Cold', 4:'Poison', 5:'Disease',
                        6:'Chromatic', 7:'Prismatic', 8:'Physical', 9:'Corruption' };
// banedmgbody (common/bodytypes.h).
const BODY_TYPE_LABEL = {
    1:'Humanoid', 2:'Lycanthrope', 3:'Undead', 4:'Giant', 5:'Construct', 6:'Extraplanar',
    7:'Magical', 8:'Summoned Undead', 9:'Raid Giant', 10:'Raid Coldain', 12:'Vampire',
    13:"Aten Ha Ra", 14:'Greater Akheva', 15:"Khati Sha", 16:'Seru', 17:'Grieg Veneficus',
    18:"Draz Nurakk", 19:'Zek', 20:'Luggald', 21:'Animal', 22:'Insect', 23:'Monster',
    24:'Summoned', 25:'Plant', 26:'Dragon', 27:'Summoned', 28:'Summoned', 29:'Dragon',
    30:'Velious Dragon', 31:'Familiar', 32:'Dragon', 33:'Boxes', 34:'Muramite',
};
// bardtype (ItemType 23-26, 50 singing, 51 all).
const INSTRUMENT_LABEL = { 23:'Wind Instruments', 24:'Stringed Instruments', 25:'Brass Instruments',
                           26:'Percussion Instruments', 50:'Singing', 51:'All Instruments' };
// skillmodtype / extradmgskill (common/skills.h SkillType).
const SKILL_LABEL = [
    '1H Blunt','1H Slashing','2H Blunt','2H Slashing','Abjuration','Alteration','Apply Poison',
    'Archery','Backstab','Bind Wound','Bash','Block','Brass Instruments','Channeling',
    'Conjuration','Defense','Disarm','Disarm Traps','Divination','Dodge','Double Attack',
    'Dragon Punch','Dual Wield','Eagle Strike','Evocation','Feign Death','Flying Kick','Forage',
    'Hand to Hand','Hide','Kick','Meditate','Mend','Offense','Parry','Pick Lock','Piercing',
    'Riposte','Round Kick','Safe Fall','Sense Heading','Singing','Sneak','Specialize Abjuration',
    'Specialize Alteration','Specialize Conjuration','Specialize Divination',
    'Specialize Evocation','Pick Pockets','Stringed Instruments','Swimming','Throwing',
    'Tiger Claw','Tracking','Wind Instruments','Fishing','Make Poison','Tinkering','Research',
    'Alchemy','Baking','Tailoring','Sense Traps','Blacksmithing','Fletching','Brewing',
    'Alcohol Tolerance','Begging','Jewelry Making','Pottery','Percussion Instruments',
    'Intimidation','Berserking','Taunt',
];

// --- Small utils -------------------------------------------------------
function escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, c => ({
        '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
    })[c]);
}

// --- Session reset -----------------------------------------------------
// Wipe every per-session bit of state AND scrub the DOM so nothing from the
// previous character bleeds into the next view. Called on logout and on
// change-character.
function resetSessionUi({ keepAccount = false } = {}) {
    if (!keepAccount) state.account_id = null;
    state.character = null;
    state.bots = [];
    state.selected_bot = null;
    state.bot_equipment = [];
    state.bot_items = {};
    state.player_items = [];
    state.player_items_by_id = {};
    state.equipment_selected_source = null;
    state.bot_vault = [];
    state.vault_available = false;
    state.vault_selected = null;
    state.spells = [];
    state.spell_filter = '';
    state.spell_sort = 'level_asc';
    state.only_overrides = false;
    state.show_inactive = false;
    state.tactics = null;
    // Force the detail panel back to its "pick a bot" state.
    document.getElementById('detail-content').classList.add('hidden');
    document.getElementById('detail-placeholder').classList.remove('hidden');
    const groupsEl = document.getElementById('bot-groups');
    if (groupsEl) groupsEl.innerHTML = '';
    document.getElementById('bot-empty').classList.add('hidden');
    document.getElementById('roster-count').textContent = '';
    document.getElementById('roster-search').value = '';
    document.getElementById('roster-sort').value = 'level_desc';
    state.roster_search = '';
    state.roster_sort = 'level_desc';
    state.favorites = new Set();
    state.collapsed_groups = new Set();
    state.raid_roster = new Set();
    state.contract_items = {};
    state.epic_filter = null;
    document.getElementById('bot-paperdoll').innerHTML = '';
    document.getElementById('bot-vault').innerHTML = '';
    document.getElementById('vault-count').textContent = '';
    document.getElementById('tactics-line').textContent = '';
    document.getElementById('epics-line').textContent = '';
    document.getElementById('player-inventory').innerHTML = '';
    document.getElementById('spell-list').innerHTML = '';
    document.getElementById('bot-name').textContent = '--';
    document.getElementById('bot-subtitle').textContent = '--';
    document.getElementById('char-name').textContent = '--';
    document.getElementById('char-title').textContent = '--';
    const charAv = document.getElementById('char-avatar-host');
    if (charAv) charAv.innerHTML = '';
    document.getElementById('inv-count').textContent = '';
    const filterInput = document.getElementById('spell-filter');
    if (filterInput) filterInput.value = '';
    const onlyOverridesInput = document.getElementById('spell-only-overrides');
    if (onlyOverridesInput) onlyOverridesInput.checked = false;
    const showInactiveInput = document.getElementById('spell-show-inactive');
    if (showInactiveInput) showInactiveInput.checked = false;
    document.getElementById('spell-inactive-count').textContent = '';
    const sortInput = document.getElementById('spell-sort');
    if (sortInput) sortInput.value = 'level_asc';
    hideTooltip();
}

// --- Global event wiring ----------------------------------------------
document.addEventListener('click', async (ev) => {
    const t = ev.target;
    if (t.matches('[data-action="logout"]')) {
        await api('logout.php', { method: 'POST' }).catch(() => {});
        resetSessionUi();
        showLogin();
    }
    if (t.matches('[data-action="change-character"]')) {
        resetSessionUi({ keepAccount: true });
        showCharacterSelect();
    }
    if (t.matches('.tab')) setTab(t.dataset.tab);
    if (t.matches('.inv-tab')) {
        document.querySelectorAll('.inv-tab').forEach(x => x.classList.toggle('active', x === t));
        state.active_inv_tab = t.dataset.inv;
        renderPlayerInventory();
    }
    if (t.matches('[data-epic-filter]')) toggleEpicFilter(t.dataset.epicFilter);
    // Roster group collapse toggle.
    const groupHeader = t.closest('[data-action="toggle-group"]');
    if (groupHeader) {
        toggleGroupCollapse(groupHeader.dataset.role);
    }
});

document.addEventListener('input', (ev) => {
    if (ev.target.id === 'spell-filter') {
        state.spell_filter = ev.target.value;
        renderSpells();
    }
    if (ev.target.id === 'roster-search') {
        state.roster_search = ev.target.value;
        renderBotGroups();
    }
});
document.addEventListener('change', (ev) => {
    if (ev.target.id === 'spell-only-overrides') {
        state.only_overrides = ev.target.checked;
        renderSpells();
    }
    if (ev.target.id === 'spell-show-inactive') {
        state.show_inactive = ev.target.checked;
        renderSpells();
    }
    if (ev.target.id === 'spell-sort') {
        state.spell_sort = ev.target.value;
        renderSpells();
    }
    if (ev.target.id === 'roster-sort') {
        state.roster_sort = ev.target.value;
        renderBotGroups();
    }
});

boot();
