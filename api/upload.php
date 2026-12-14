<?php
/**
 * TransAI Upload API — Upsert mode by rm_id
 */
require_once __DIR__ . '/config.php';

if ($_SERVER['REQUEST_METHOD'] === 'GET' && isset($_GET['capabilities']) && $_GET['capabilities'] === '1') {
    header('Cache-Control: no-store');
    successResponse(array('capabilities' => array('snapshotImport' => 'safe-v1')));
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    errorResponse('Only POST method is allowed', 405);
}

$input = json_decode(file_get_contents('php://input'), true);
if (!$input || !is_array($input)) {
    errorResponse('Invalid JSON payload', 400);
}

$projects = isset($input['projects']) ? $input['projects'] : array();
$meta     = isset($input['meta']) ? $input['meta'] : array();
if (!is_array($meta)) errorResponse('Invalid metadata', 400);
foreach (array('rmFilename', 'dbFilename', 'aiFilename', 'notes') as $field) {
    if (isset($meta[$field]) && !is_string($meta[$field])) errorResponse('Invalid metadata: ' . $field, 400);
}

// Validate the snapshot before inspecting individual project fields.

if (empty($projects) || !is_array($projects) || array_keys($projects) !== range(0, count($projects) - 1)) {
    errorResponse('No projects data provided', 400);
}

// These fields are produced by the RM/DB parser and overwrite stored data.
// Missing or malformed fields must not silently become empty strings or zero.
$stringFields = array('name', 'topic', 'department', 'startDate', 'endDate', 'effects', 'effectType', 'mingos',
    'rmStatus', 'dbStatus', 'dbLeader', 'dbResponsible', 'reductionDate', 'createdDate', 'updatedDate');
$numberFields = array('effectAmount', 'laborRelease', 'reductionPlan', 'costFOT', 'costDirect', 'costInfra',
    'costTotal', 'economicEffect', 'delta', 'laborClaimed', 'reductionActual', 'releaseOther');
// Reject the complete snapshot before any write if even one project is unsafe.
$uploadedRmIds = array();
$projectByRmId = array();
foreach ($projects as $project) {
    if (!is_array($project)) errorResponse('Invalid project data', 400);
    foreach ($stringFields as $field) {
        if (!isset($project[$field]) || !is_string($project[$field])) errorResponse('Invalid or missing project field: ' . $field, 400);
    }
    foreach ($numberFields as $field) {
        if (!isset($project[$field]) || (!is_int($project[$field]) && !is_float($project[$field]) && !is_string($project[$field])) ||
            !is_numeric($project[$field]) || !is_finite((float)$project[$field])) errorResponse('Invalid or missing project field: ' . $field, 400);
    }
    if (array_key_exists('nonMaterialEffect', $project) && $project['nonMaterialEffect'] !== null && !is_string($project['nonMaterialEffect'])) {
        errorResponse('Invalid nonMaterialEffect', 400);
    }
    if (!is_array($project) || !isset($project['name'], $project['department']) ||
        !is_string($project['name']) || !is_string($project['department']) ||
        !isset($project['link']) || !is_string($project['link']) ||
        !preg_match('~(?:^|/)issues/([1-9][0-9]*)(?:[?#]|/$|$)~', $project['link'], $match) ||
        strlen($match[1]) > 10 || (float)$match[1] > 2147483647 ||
        (array_key_exists('tags', $project) && $project['tags'] !== null && !is_string($project['tags']))) {
        errorResponse('Invalid project data or ID', 400);
    }
    $rmId = (int)$match[1];
    if (isset($projectByRmId[$rmId])) {
        errorResponse('Duplicate project ID', 400);
    }
    $uploadedRmIds[] = $rmId;
    $projectByRmId[$rmId] = $project;
}
$uploadedRmIdsSet = array_flip($uploadedRmIds);
if (isset($input['aiData'])) {
    if (!is_array($input['aiData'])) {
        errorResponse('Invalid AI data', 400);
    }
    foreach ($input['aiData'] as $aiId => $analysis) {
        $aiId = (string)$aiId;
        if (!preg_match('/^[1-9][0-9]*$/D', $aiId) || strlen($aiId) > 10 || (float)$aiId > 2147483647) {
            errorResponse('Invalid AI project ID', 400);
        }
        // AI files may contain more IDs than the RM/DB intersection. Never
        // write those records: they would otherwise surface on a later import.
        if (!isset($uploadedRmIdsSet[(int)$aiId])) {
            unset($input['aiData'][$aiId]);
        }
    }
}

$pdo = getDbConnection();
$lockName = null;
$hasLock = false;

try {
    // The deployed server has an empty sql_mode: prevent silent truncation and
    // out-of-range coercion of user data while leaving its global mode untouched.
    $sqlMode = $pdo->query('SELECT @@SESSION.sql_mode')->fetchColumn();
    $modes = array_filter(explode(',', $sqlMode));
    if (!in_array('STRICT_ALL_TABLES', $modes, true) && !in_array('STRICT_TRANS_TABLES', $modes, true)) {
        $modes[] = 'STRICT_ALL_TABLES';
        $modeStmt = $pdo->prepare('SET SESSION sql_mode = ?');
        $modeStmt->execute(array(implode(',', $modes)));
    }
    // A per-database advisory lock serializes all instances of this endpoint.
    $lockName = 'transai.snapshot.' . sha1($pdo->query('SELECT DATABASE()')->fetchColumn());
    $lockStmt = $pdo->prepare('SELECT GET_LOCK(?, 0)');
    $lockStmt->execute(array($lockName));
    if ((int)$lockStmt->fetchColumn() !== 1) {
        errorResponse('Another snapshot import is in progress', 409);
    }
    $hasLock = true;
    $pdo->beginTransaction();

    // Keep the log and all snapshot changes in the same transaction.
    $batchStmt = $pdo->prepare('INSERT INTO upload_batches (rm_filename, db_filename, ai_filename, total_records, notes) VALUES (?, ?, ?, ?, ?)');
    $batchStmt->execute(array($meta['rmFilename'] ?? '', $meta['dbFilename'] ?? '', $meta['aiFilename'] ?? '', count($uploadedRmIds), $meta['notes'] ?? ''));
    $batchId = (int)$pdo->lastInsertId();

    // Step 1: Load all existing projects from DB
    $existingStmt = $pdo->query("SELECT id, rm_id, is_deleted FROM projects");
    $existingRows = $existingStmt->fetchAll();

    $dbByRmId = array();
    $dbRmIds  = array();
    foreach ($existingRows as $row) {
        $rid = (int)$row['rm_id'];
        $dbByRmId[$rid] = array('id' => (int)$row['id'], 'is_deleted' => (int)$row['is_deleted']);
        $dbRmIds[] = $rid;
    }

    // Snapshot IDs were validated before starting the transaction.

    // Step 3: Pre-compute verdicts
    $verdictMap = array();
    if (!empty($input['aiData']) && is_array($input['aiData'])) {
        foreach ($input['aiData'] as $rmIdStr => $analysis) {
            if (is_array($analysis)) {
                $verdictMap[(int)$rmIdStr] = extractVerdictFromAI($analysis);
            }
        }
    }

    // Step 4: Mark DB projects NOT in upload as deleted
    $toDelete = array();
    foreach ($dbRmIds as $rid) {
        if (!isset($uploadedRmIdsSet[$rid])) {
            $toDelete[] = $rid;
        }
    }
    if (!empty($toDelete)) {
        $placeholders = implode(',', array_fill(0, count($toDelete), '?'));
        $delStmt = $pdo->prepare("UPDATE projects SET is_deleted = 1, deleted_at = NOW() WHERE rm_id IN ($placeholders)");
        $delStmt->execute($toDelete);
    }

    // Step 5: Upsert projects
    $inserted = 0; $updated = 0; $restored = 0;

    $updStmt = $pdo->prepare("
        UPDATE projects SET
            name = :name, topic = :topic, department = :department,
            link = :link, start_date = :start_date, end_date = :end_date,
            effects = :effects, effect_type = :effect_type, effect_amount = :effect_amount,
            labor_release = :labor_release, reduction_plan = :reduction_plan, mingos = :mingos,
            cost_fot = :cost_fot, cost_direct = :cost_direct, cost_infra = :cost_infra, cost_total = :cost_total,
            economic_effect = :economic_effect, delta = :delta,
            non_material_effect = CASE WHEN :has_non_material_effect = 1 THEN :non_material_effect ELSE non_material_effect END,
            rm_status = :rm_status, db_status = :db_status, db_leader = :db_leader, db_responsible = :db_responsible,
            labor_claimed = :labor_claimed, reduction_actual = :reduction_actual, release_other = :release_other,
            reduction_date = :reduction_date,
            created_date = :created_date, updated_date = :updated_date,
            ai_verdict = CASE WHEN :has_ai_v = 1 THEN :ai_verdict ELSE ai_verdict END,
            ai_reasoning = CASE WHEN :has_ai_r = 1 THEN :ai_reasoning ELSE ai_reasoning END,
            tags = CASE WHEN :has_tags = 1 THEN :tags ELSE tags END,
            is_deleted = 0, deleted_at = NULL
        WHERE rm_id = :rm_id
    ");

    $insStmt = $pdo->prepare("
        INSERT INTO projects (
            batch_id, rm_id, link, name, topic, department,
            start_date, end_date, effects, effect_type, effect_amount,
            labor_release, reduction_plan, mingos,
            cost_fot, cost_direct, cost_infra, cost_total,
            economic_effect, delta, non_material_effect,
            rm_status, db_status, db_leader, db_responsible,
            labor_claimed, reduction_actual, release_other, reduction_date,
            created_date, updated_date,
            ai_verdict, ai_reasoning, tags
        ) VALUES (
            :batch_id, :rm_id, :link, :name, :topic, :department,
            :start_date, :end_date, :effects, :effect_type, :effect_amount,
            :labor_release, :reduction_plan, :mingos,
            :cost_fot, :cost_direct, :cost_infra, :cost_total,
            :economic_effect, :delta, :non_material_effect,
            :rm_status, :db_status, :db_leader, :db_responsible,
            :labor_claimed, :reduction_actual, :release_other, :reduction_date,
            :created_date, :updated_date,
            :ai_verdict, :ai_reasoning, :tags
        )
    ");

    foreach ($projectByRmId as $rmId => $project) {
        $aiVerdict = 'Нет данных';
        $aiReasoning = 'Данные ИИ-анализа отсутствуют';
        if (isset($verdictMap[$rmId]) && $verdictMap[$rmId] !== 'Нет данных') {
            $aiVerdict = $verdictMap[$rmId];
            $aiCols = $input['aiData'][(string)$rmId] ?? array();
            $lines = array();
            foreach ($aiCols as $colName => $colValue) {
                $lines[] = $colName . ': ' . $colValue;
            }
            $aiReasoning = implode("\n", $lines);
        }

        $params = array(
            ':rm_id'            => $rmId,
            ':link'             => isset($project['link']) ? $project['link'] : '',
            ':name'             => isset($project['name']) ? $project['name'] : '',
            ':topic'            => isset($project['topic']) ? $project['topic'] : '',
            ':department'       => isset($project['department']) ? $project['department'] : '',
            ':start_date'       => isset($project['startDate']) ? $project['startDate'] : '',
            ':end_date'         => isset($project['endDate']) ? $project['endDate'] : '',
            ':effects'          => isset($project['effects']) ? $project['effects'] : '',
            ':effect_type'      => isset($project['effectType']) ? $project['effectType'] : '',
            ':effect_amount'    => isset($project['effectAmount']) ? $project['effectAmount'] : 0,
            ':labor_release'    => isset($project['laborRelease']) ? $project['laborRelease'] : 0,
            ':reduction_plan'   => isset($project['reductionPlan']) ? $project['reductionPlan'] : 0,
            ':mingos'           => isset($project['mingos']) ? $project['mingos'] : 'Нет',
            ':cost_fot'         => isset($project['costFOT']) ? $project['costFOT'] : 0,
            ':cost_direct'      => isset($project['costDirect']) ? $project['costDirect'] : 0,
            ':cost_infra'       => isset($project['costInfra']) ? $project['costInfra'] : 0,
            ':cost_total'       => isset($project['costTotal']) ? $project['costTotal'] : 0,
            ':economic_effect'  => isset($project['economicEffect']) ? $project['economicEffect'] : 0,
            ':delta'            => isset($project['delta']) ? $project['delta'] : 0,
            ':non_material_effect' => isset($project['nonMaterialEffect']) ? $project['nonMaterialEffect'] : '',
            ':has_non_material_effect' => isset($project['nonMaterialEffect']) ? 1 : 0,
            ':rm_status'        => isset($project['rmStatus']) ? $project['rmStatus'] : '',
            ':db_status'        => isset($project['dbStatus']) ? $project['dbStatus'] : '',
            ':db_leader'        => isset($project['dbLeader']) ? $project['dbLeader'] : '',
            ':db_responsible'   => isset($project['dbResponsible']) ? $project['dbResponsible'] : '',
            ':labor_claimed'    => isset($project['laborClaimed']) ? $project['laborClaimed'] : 0,
            ':reduction_actual' => isset($project['reductionActual']) ? $project['reductionActual'] : 0,
            ':release_other'    => isset($project['releaseOther']) ? $project['releaseOther'] : 0,
            ':reduction_date'   => isset($project['reductionDate']) ? $project['reductionDate'] : '',
            ':created_date'     => isset($project['createdDate']) ? $project['createdDate'] : '',
            ':updated_date'     => isset($project['updatedDate']) ? $project['updatedDate'] : '',
            ':ai_verdict'       => $aiVerdict,
            ':ai_reasoning'     => $aiReasoning,
            ':has_ai_v'         => ($aiVerdict !== 'Нет данных') ? 1 : 0,
            ':has_ai_r'         => ($aiVerdict !== 'Нет данных') ? 1 : 0,
            ':has_tags'         => isset($project['tags']) ? 1 : 0,
            ':tags'             => isset($project['tags']) ? $project['tags'] : '',
        );

        if (isset($dbByRmId[$rmId])) {
            $updStmt->execute($params);
            if ($dbByRmId[$rmId]['is_deleted'] === 1) {
                $restored++;
            } else {
                $updated++;
            }
        } else {
            // INSERT has no presence-flag placeholders (native prepares reject extras).
            $insParams = $params;
            unset($insParams[':has_ai_v'], $insParams[':has_ai_r'], $insParams[':has_tags'], $insParams[':has_non_material_effect']);
            $insParams[':batch_id'] = $batchId;
            $insStmt->execute($insParams);
            $dbByRmId[$rmId] = array('id' => (int)$pdo->lastInsertId(), 'is_deleted' => 0);
            $inserted++;
        }
    }

    // Step 6: Upsert AI analysis
    if (!empty($input['aiData']) && is_array($input['aiData'])) {
        // The older deployed schema requires both columns; the fresh schema lacks them.
        $aiColumns = $pdo->query('SHOW COLUMNS FROM ai_analysis')->fetchAll(PDO::FETCH_COLUMN);
        $hasAiBatch = in_array('batch_id', $aiColumns, true);
        $hasAiProject = in_array('project_id', $aiColumns, true);
        $extraColumns = ($hasAiBatch ? ', batch_id' : '') . ($hasAiProject ? ', project_id' : '');
        $extraValues = ($hasAiBatch ? ', :batch_id' : '') . ($hasAiProject ? ', :project_id' : '');
        $extraUpdates = ($hasAiBatch ? ', batch_id = VALUES(batch_id)' : '') . ($hasAiProject ? ', project_id = VALUES(project_id)' : '');
        $aiStmt = $pdo->prepare("
            INSERT INTO ai_analysis (rm_id, col_name, col_value$extraColumns)
            VALUES (:rm_id, :col_name, :col_value$extraValues)
            ON DUPLICATE KEY UPDATE
                col_value = VALUES(col_value),
                is_deleted = 0,
                deleted_at = NULL,
                updated_at = NOW()$extraUpdates
        ");

        foreach ($input['aiData'] as $rmIdStr => $analysis) {
            if (!is_array($analysis)) continue;
            $rmId = (int)$rmIdStr;
            foreach ($analysis as $colName => $colValue) {
                $aiParams = array(
                    ':rm_id'      => $rmId,
                    ':col_name'   => $colName,
                    ':col_value'  => is_string($colValue) ? $colValue : json_encode($colValue),
                );
                if ($hasAiBatch) $aiParams[':batch_id'] = $batchId;
                if ($hasAiProject) $aiParams[':project_id'] = $dbByRmId[$rmId]['id'];
                $aiStmt->execute($aiParams);
            }
        }

    }

    // Analysis visibility follows the accepted snapshot, even when aiData is omitted.
    // Reactivate all retained columns for returning IDs, not only newly supplied columns.
    $activeAiPlaceholders = implode(',', array_fill(0, count($uploadedRmIds), '?'));
    $restoreAiStmt = $pdo->prepare("UPDATE ai_analysis SET is_deleted = 0, deleted_at = NULL WHERE rm_id IN ($activeAiPlaceholders) AND is_deleted <> 0");
    $restoreAiStmt->execute($uploadedRmIds);
    $excludeAiStmt = $pdo->prepare("UPDATE ai_analysis SET is_deleted = 1, deleted_at = NOW() WHERE rm_id NOT IN ($activeAiPlaceholders) AND is_deleted = 0");
    $excludeAiStmt->execute($uploadedRmIds);

    $pdo->commit();
    // A committed snapshot must not be reported as failed because lock release failed.
    try {
        $releaseStmt = $pdo->prepare('SELECT RELEASE_LOCK(?)');
        $releaseStmt->execute(array($lockName));
        $hasLock = false;
    } catch (Throwable $ignored) {
        // Closing the connection releases the lock.
    }

    $recommended = 0; $notRecommended = 0; $noData = 0;
    foreach ($uploadedRmIds as $rmId) {
        if (isset($verdictMap[$rmId])) {
            $v = $verdictMap[$rmId];
            if ($v === 'рекомендован к внедрению' || $v === 'однозначно рекомендуется' || $v === 'рекомендуется с учетом социальной направленности' || $v === 'рекомендуется с учетом внесения изменений') {
                $recommended++;
            } else {
                $notRecommended++;
            }
        } else {
            $noData++;
        }
    }

    successResponse(array(
        'inserted'       => $inserted,
        'updated'        => $updated,
        'restored'       => $restored,
        'deleted'        => count($toDelete),
        'totalProcessed' => count($uploadedRmIds),
        'verdictStats'   => array('recommended' => $recommended, 'notRecommended' => $notRecommended, 'noData' => $noData),
        'message'        => "Обработано " . count($uploadedRmIds) . " проектов: {$inserted} новых, {$updated} обновлено, {$restored} восстановлено, " . count($toDelete) . " удалено.",
    ));

} catch (Throwable $e) {
    if ($pdo->inTransaction()) {
        $pdo->rollBack();
    }
    if ($hasLock) {
        try {
            $releaseStmt = $pdo->prepare('SELECT RELEASE_LOCK(?)');
            $releaseStmt->execute(array($lockName));
        } catch (Throwable $ignored) {
            // The connection closing also releases its advisory lock.
        }
    }
    errorResponse('Upload failed: ' . $e->getMessage(), 500);
}

function extractVerdictFromAI($analysis) {
    $positivePatterns = array('однозначно рекомендуется','рекомендован к внедрению','рекомендуется к внедрению','рекомендуется','рекомендован','целесообразно','эффективен','положительная дельта','окупаемость');
    $negativePatterns = array('не рекомендован к внедрению','не рекомендуется','не рекомендован','нецелесообразно','неэффективен','отрицательная дельта','не окупается');
    foreach ($analysis as $value) {
        $val = mb_strtolower((string)$value);
        foreach ($negativePatterns as $pattern) { if (mb_stripos($val, $pattern) !== false) return 'не рекомендован к внедрению'; }
        foreach ($positivePatterns as $pattern) { if (mb_stripos($val, $pattern) !== false) return 'рекомендован к внедрению'; }
    }
    return 'Нет данных';
}
