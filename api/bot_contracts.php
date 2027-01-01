<?php
/**
 * Bot contracts, read-only: how far each bot is with its class epic (^epic),
 * the 10th Coldain ring (^ring) and the last prayer shawl (^shawl).
 *
 * Mirrors BotEpics::List and BotEvents::List (Server zone/bot_epics.cpp,
 * zone/bot_events.cpp), so this page and the game say the same thing. Nothing
 * runs for a bot while it is camped: the server adds the free time when the bot
 * spawns. Until then it has to be worked out from bot_data.last_spawn, which is
 * the last time the bot was saved in the world (camp, zoning or autosave).
 *
 * Tables: 2026_12_23_bots_epic_contracts.sql, 2026_12_24_bots_event_contracts.sql.
 * Without them there is simply nothing to show.
 */

require_once __DIR__ . '/bot_vault.php';

const CONTRACT_STATES = [0 => 'errands', 1 => 'ready', 2 => 'killed', 3 => 'done', 4 => 'trip'];

// event id => kind, errand rule and its default in common/ruletypes.h
const CONTRACT_EVENTS = [
    1 => ['ring',  'Bots:RingErrandSeconds',  172800],
    2 => ['shawl', 'Bots:ShawlErrandSeconds', 345600],
];

function contract_tables_exist(array $tables): bool {
    $marks = implode(',', array_fill(0, count($tables), '?'));
    $stmt = db()->prepare(
        "SELECT COUNT(*) FROM information_schema.tables
         WHERE table_schema = DATABASE() AND table_name IN ($marks)"
    );
    $stmt->execute($tables);
    return (int) $stmt->fetchColumn() === count($tables);
}

function contract_rule_seconds(string $rule, int $default): int {
    $stmt = db()->prepare(
        "SELECT v.rule_value FROM rule_values v JOIN rule_sets s ON s.ruleset_id = v.ruleset_id
         WHERE s.name = 'default' AND v.rule_name = :r LIMIT 1"
    );
    $stmt->execute([':r' => $rule]);
    $value = $stmt->fetchColumn();
    return $value === false ? $default : max(0, (int) $value);
}

/** The free time a bot has collected, counting the time since it was last seen. */
function contract_errands(array $row, int $total): array {
    $since = max((int) $row['credited_at'], (int) $row['last_spawn']);
    $done  = (int) $row['errand_seconds'] + max(0, (int) $row['now'] - $since);
    return ['done_seconds' => min($done, $total), 'total_seconds' => $total];
}

/** "1,2,0,3" or separate columns -> item ids without the zeroes. */
function contract_item_ids(...$values): array {
    return array_values(array_unique(array_filter(array_map('intval', explode(',', implode(',', $values))))));
}

/** Which of these items the owner's bots have, worn or in the vault: bot_id => item ids. */
function contract_items_held(int $owner_id, array $item_ids): array {
    if (!$item_ids) return [];
    $marks = implode(',', array_fill(0, count($item_ids), '?'));
    $held  = [];
    foreach (vault_available() ? ['bot_inventories', 'bot_vault'] : ['bot_inventories'] as $table) {
        $stmt = db()->prepare(
            "SELECT t.bot_id, t.item_id FROM `$table` t JOIN bot_data b ON b.bot_id = t.bot_id
             WHERE b.owner_id = ? AND t.item_id IN ($marks)"
        );
        $stmt->execute(array_merge([$owner_id], $item_ids));
        foreach ($stmt->fetchAll() as $r) $held[(int) $r['bot_id']][] = (int) $r['item_id'];
    }
    return $held;
}

/**
 * The reward entry of a bot that is done, or that holds the reward without a
 * contract (from before contracts, or lent by the player). $given is what a
 * contract gives, shown if the bot does not have it at hand.
 */
function contract_done(string $kind, array $held, array $given): array {
    return ['kind' => $kind, 'state' => 'done', 'item_ids' => $held ? array_values(array_unique($held)) : $given];
}

function epic_contracts(int $owner_id, array $class_of): array {
    if (!contract_tables_exist(['bot_epic_contracts', 'bot_epic_classes', 'bot_epic_bosses'])) return [];

    $defs = [];
    $all_items = [];
    foreach (db()->query('SELECT * FROM bot_epic_classes WHERE enabled = 1')->fetchAll() as $d) {
        $d['given'] = contract_item_ids($d['item_1'], $d['item_2']);
        $d['any']   = contract_item_ids($d['item_1'], $d['item_2'], $d['alt_item']);
        $all_items  = array_merge($all_items, $d['any']);
        $defs[(int) $d['class']] = $d;
    }
    $held = contract_items_held($owner_id, array_values(array_unique($all_items)));

    // The boss may come from the class's own list or from the pool (class 0).
    $stmt = db()->prepare(
        'SELECT e.*, b.last_spawn, UNIX_TIMESTAMP() AS now,
                COALESCE(own.name, pool.name) AS boss, COALESCE(own.zone_name, pool.zone_name) AS boss_zone,
                COALESCE(own.triggered, pool.triggered) AS triggered
         FROM bot_epic_contracts e
         JOIN bot_data b ON b.bot_id = e.bot_id
         LEFT JOIN bot_epic_bosses own  ON own.class = e.class AND own.npc_type_id = e.boss_npc_id
         LEFT JOIN bot_epic_bosses pool ON pool.class = 0      AND pool.npc_type_id = e.boss_npc_id
         WHERE e.owner_id = :cid'
    );
    $stmt->execute([':cid' => $owner_id]);
    $rows = $stmt->fetchAll();

    // Once one bot of a class is done, the others make that trip alone (state trip).
    $knows_way = [];
    foreach ($rows as $r) {
        if ((int) $r['state'] === 3) $knows_way[(int) $r['class']] = true;
    }

    $total = contract_rule_seconds('Bots:EpicErrandSeconds', 172800);
    $trip_total = contract_rule_seconds('Bots:EpicTripSeconds', 21600);
    $out = [];
    foreach ($rows as $r) {
        $bot_id = (int) $r['bot_id'];
        $class  = (int) $r['class'];
        $def    = $defs[$class] ?? null;
        $state  = CONTRACT_STATES[(int) $r['state']] ?? 'done';

        if ($state === 'done') {
            $mine = array_intersect($held[$bot_id] ?? [], $def['any'] ?? []);
            $out[$bot_id] = contract_done('epic', $mine, $def['given'] ?? []);
            continue;
        }
        $c = ['kind' => 'epic', 'state' => $state];
        if ($state === 'errands') $c += contract_errands($r, $total);
        if ($state === 'trip')    $c += contract_errands($r, $trip_total) + ['turnin' => $def['turnin_where'] ?? null];
        if ($state === 'ready')   $c += ['boss' => $r['boss'], 'zone' => $r['boss_zone'], 'summon' => (bool) $r['triggered']];
        if ($state === 'killed') {
            $trip = $def && (int) $def['turnin_npc_id'] && !isset($knows_way[$class]);
            $c['turnin'] = $trip ? $def['turnin_where'] : null;
        }
        $out[$bot_id] = $c;
    }

    foreach ($held as $bot_id => $items) {
        $mine = array_intersect($items, $defs[$class_of[$bot_id] ?? 0]['any'] ?? []);
        if ($mine && !isset($out[$bot_id])) $out[$bot_id] = contract_done('epic', $mine, []);
    }
    return $out;
}

/** bot_id => list of ring and shawl contracts. */
function event_contracts(int $owner_id): array {
    if (!contract_tables_exist(['bot_event_contracts', 'bot_event_defs'])) return [];

    $defs = [];
    $all_items = [];
    foreach (db()->query('SELECT * FROM bot_event_defs WHERE enabled = 1')->fetchAll() as $d) {
        $d['any']  = contract_item_ids($d['item_id'], $d['same_items']);
        $all_items = array_merge($all_items, $d['any']);
        $defs[(int) $d['event']] = $d;
    }
    $held = contract_items_held($owner_id, array_values(array_unique($all_items)));

    $stmt = db()->prepare(
        'SELECT e.*, b.last_spawn, UNIX_TIMESTAMP() AS now
         FROM bot_event_contracts e JOIN bot_data b ON b.bot_id = e.bot_id
         WHERE e.owner_id = :cid ORDER BY e.event'
    );
    $stmt->execute([':cid' => $owner_id]);

    $by_bot = [];
    foreach ($stmt->fetchAll() as $r) {
        $event = (int) $r['event'];
        if (!isset(CONTRACT_EVENTS[$event])) continue;
        [$kind, $rule, $default] = CONTRACT_EVENTS[$event];
        $bot_id = (int) $r['bot_id'];
        $def    = $defs[$event] ?? null;
        $state  = CONTRACT_STATES[(int) $r['state']] ?? 'done';

        if ($state === 'done') {
            $mine = array_intersect($held[$bot_id] ?? [], $def['any'] ?? []);
            $by_bot[$bot_id][$event] = contract_done($kind, $mine, $def ? [(int) $def['item_id']] : []);
            continue;
        }
        $c = ['kind' => $kind, 'state' => $state];
        if ($state === 'errands') $c += contract_errands($r, contract_rule_seconds($rule, $default));
        if ($state === 'ready')   $c += ['boss' => $def['boss_name'] ?? null, 'zone' => $def['boss_zone_name'] ?? null, 'summon' => $kind === 'ring'];
        if ($state === 'killed')  $c['turnin'] = $def['turnin_where'] ?? null;
        $by_bot[$bot_id][$event] = $c;
    }

    foreach ($held as $bot_id => $items) {
        foreach ($defs as $event => $def) {
            $mine = array_intersect($items, $def['any']);
            if ($mine && !isset($by_bot[$bot_id][$event]) && isset(CONTRACT_EVENTS[$event])) {
                $by_bot[$bot_id][$event] = contract_done(CONTRACT_EVENTS[$event][0], $mine, []);
            }
        }
    }
    return array_map(function ($list) { ksort($list); return array_values($list); }, $by_bot);
}

/**
 * Every contract of the owner's bots: bot_id => list, the epic first.
 * $class_of: bot_id => class, for the bots of this owner.
 */
function contracts_for_owner(int $owner_id, array $class_of): array {
    $out = [];
    foreach (epic_contracts($owner_id, $class_of) as $bot_id => $c) $out[$bot_id][] = $c;
    foreach (event_contracts($owner_id) as $bot_id => $list) {
        $out[$bot_id] = array_merge($out[$bot_id] ?? [], $list);
    }
    return $out;
}
