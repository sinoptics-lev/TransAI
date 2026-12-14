<?php
/** Integration test: isolated MariaDB instance only, never a configured application DB.
 * Start a disposable server on 127.0.0.1:33489 with its datadir under TMPDIR,
 * then run: php tests/backend/snapshot_import.php
 */
$base = str_replace('\\', '/', getenv('TMPDIR') ?: '');
if (!$base || !is_dir($base)) throw new RuntimeException('TMPDIR must be an existing scratch directory');
$expectedData = realpath($base . '/transai-isolated-db');
if (!$expectedData) throw new RuntimeException('Dedicated scratch datadir missing');
$pdo = new PDO('mysql:host=127.0.0.1;port=33489;charset=utf8mb4', 'root', '', [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_EMULATE_PREPARES => false]);
$info = $pdo->query('SELECT @@port AS port, @@datadir AS datadir')->fetch(PDO::FETCH_ASSOC);
if ((int)$info['port'] !== 33489 || realpath($info['datadir']) !== $expectedData) throw new RuntimeException('Refusing to touch non-isolated MariaDB');
if (stripos($pdo->query('SELECT VERSION()')->fetchColumn(), 'MariaDB') === false) throw new RuntimeException('MariaDB required');
$db = 'transai_test_' . bin2hex(random_bytes(6));
$dir = $base . '/' . $db;
mkdir($dir);
$server = null;
try {
    $pdo->exec("CREATE DATABASE `$db` CHARACTER SET utf8mb4");
    $pdo->exec("USE `$db`");
    $schema = file_get_contents(__DIR__ . '/../../api/schema.sql');
    $schema = preg_replace('/CREATE DATABASE IF NOT EXISTS.*?;\s*USE trans_ai_bd;/s', '', $schema);
    foreach (explode(';', $schema) as $sql) if (trim($sql) !== '') $pdo->exec($sql);
    $stand = in_array('--stand', $argv, true);
    if ($stand) {
        // Synthetic stand-compatible constraints, in the disposable database only.
        $pdo->exec('ALTER TABLE projects MODIFY batch_id INT NOT NULL');
        $pdo->exec('ALTER TABLE ai_analysis ADD batch_id INT NOT NULL, ADD project_id INT NOT NULL');
    }
    $sqlMode = in_array('--non-strict', $argv, true) ? '' : 'STRICT_ALL_TABLES';
    $pdo->exec("SET SESSION sql_mode='$sqlMode'");
    if ($pdo->query('SELECT @@SESSION.sql_mode')->fetchColumn() !== $sqlMode) throw new RuntimeException('Unexpected SQL mode');
    $tagColumn = $pdo->query("SHOW COLUMNS FROM projects LIKE 'tags'")->fetch(PDO::FETCH_ASSOC);
    if (!$tagColumn) throw new RuntimeException('Clean schema must provide projects.tags without a migration');
    copy(__DIR__ . '/../../api/upload.php', $dir . '/upload.php');
    copy(__DIR__ . '/../../api/projects.php', $dir . '/projects.php');
    $config = <<<'PHP'
<?php
function getDbConnection() {
    $pdo = new PDO('mysql:host=127.0.0.1;port=33489;dbname=DBNAME;charset=utf8mb4', 'root', '', [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC, PDO::ATTR_EMULATE_PREPARES => false]);
    $pdo->exec("SET SESSION sql_mode='SQLMODE'");
    return $pdo;
}
function errorResponse($message, $statusCode) { http_response_code($statusCode); header('Content-Type: application/json'); echo json_encode(['ok'=>false,'error'=>$message]); exit; }
function successResponse($data) { header('Content-Type: application/json'); echo json_encode(array_merge(['ok'=>true],$data)); exit; }
PHP;
    file_put_contents($dir . '/config.php', str_replace(['DBNAME', 'SQLMODE'], [$db, $sqlMode], $config));
    $sock = stream_socket_server('tcp://127.0.0.1:0', $errno, $errstr);
    if (!$sock) throw new RuntimeException($errstr);
    $port = (int)substr(strrchr(stream_socket_get_name($sock, false), ':'), 1);
    fclose($sock);
    $server = proc_open([PHP_BINARY, '-S', "127.0.0.1:$port", '-t', $dir], [0=>['pipe','r'],1=>['file',$dir.'/server.log','a'],2=>['file',$dir.'/server.log','a']], $pipes);
    if (!is_resource($server)) throw new RuntimeException('PHP server did not start');
    $ready = false;
    for ($i=0;$i<50;$i++) { $s=@fsockopen('127.0.0.1',$port,$errno,$errstr,0.1); if ($s) { fclose($s); $ready=true; break; } usleep(100000); }
    if (!$ready) throw new RuntimeException('PHP server not ready');
    function postSnapshot($body, $fixture = true) {
        global $port;
        // Most test cases focus on IDs or enrichment; supply a real complete
        // parser-shaped project unless testing malformed direct API input.
        if ($fixture && isset($body['projects']) && is_array($body['projects'])) {
            $defaults = [
                'topic'=>'', 'startDate'=>'', 'endDate'=>'', 'effects'=>'', 'effectType'=>'',
                'effectAmount'=>0, 'laborRelease'=>0, 'reductionPlan'=>0, 'mingos'=>'Нет',
                'costFOT'=>0, 'costDirect'=>0, 'costInfra'=>0, 'costTotal'=>0, 'economicEffect'=>0, 'delta'=>0,
                'rmStatus'=>'', 'dbStatus'=>'', 'dbLeader'=>'', 'dbResponsible'=>'', 'laborClaimed'=>0,
                'reductionActual'=>0, 'releaseOther'=>0, 'reductionDate'=>'', 'createdDate'=>'', 'updatedDate'=>''
            ];
            foreach ($body['projects'] as &$project) if (is_array($project)) $project = array_merge($defaults, $project);
            unset($project);
        }
        $context=stream_context_create(['http'=>['method'=>'POST','header'=>"Content-Type: application/json\r\n",'content'=>json_encode($body),'ignore_errors'=>true,'timeout'=>10]]);
        $raw=file_get_contents("http://127.0.0.1:$port/upload.php",false,$context);
        $status=(int)substr($http_response_header[0],9,3);
        return [$status,json_decode($raw,true),$raw];
    }
    function check($condition,$message) { if (!$condition) throw new RuntimeException($message); echo "PASS $message\n"; }
    [$status,$body,$raw]=postSnapshot([
        'projects'=>[['name'=>'batch project','department'=>'dept','link'=>'https://example.test/issues/77']],
        'meta'=>['rmFilename'=>'rm.xlsx','dbFilename'=>'db.xlsx','aiFilename'=>'ai.xlsx','notes'=>'fixture'],
        'aiData'=>['77'=>['assessment'=>'analysis'], '99'=>['outside'=>'ignored']]
    ]);
    check($status===200 && !empty($body['ok']), "batch snapshot succeeds with initial sql_mode='$sqlMode' (HTTP $status, body $raw)");
    $batch=$pdo->query('SELECT * FROM upload_batches ORDER BY id DESC LIMIT 1')->fetch(PDO::FETCH_ASSOC);
    $project=$pdo->query('SELECT id,batch_id FROM projects WHERE rm_id=77')->fetch(PDO::FETCH_ASSOC);
    check($batch && $batch['rm_filename']==='rm.xlsx' && $batch['db_filename']==='db.xlsx' && $batch['ai_filename']==='ai.xlsx' && $batch['notes']==='fixture' && (int)$batch['total_records']===1, 'batch metadata stored');
    check((int)$project['batch_id']===(int)$batch['id'], 'inserted project references batch');
    if ($stand) {
        $analysis=$pdo->query('SELECT project_id,batch_id FROM ai_analysis WHERE rm_id=77')->fetch(PDO::FETCH_ASSOC);
        check($analysis && (int)$analysis['project_id']===(int)$project['id'] && (int)$analysis['batch_id']===(int)$batch['id'], 'analysis references real project and batch');
        $pdo->exec("UPDATE ai_analysis SET project_id=0 WHERE rm_id=77");
        [$status,$body,$raw]=postSnapshot(['projects'=>[['name'=>'updated','department'=>'dept','link'=>'https://example.test/issues/77']], 'aiData'=>['77'=>['assessment'=>'changed']]]);
        $analysis=$pdo->query('SELECT project_id,batch_id,col_value FROM ai_analysis WHERE rm_id=77')->fetch(PDO::FETCH_ASSOC);
        $newBatch=(int)$pdo->query('SELECT MAX(id) FROM upload_batches')->fetchColumn();
        check($status===200 && (int)$analysis['project_id']===(int)$project['id'] && (int)$analysis['batch_id']===$newBatch && $analysis['col_value']==='changed', 'updated AI links to real project and current batch');
    }
    check((int)$pdo->query('SELECT COUNT(*) FROM ai_analysis WHERE rm_id=99')->fetchColumn()===0, 'outside AI is not stored');
    $beforeBatches=$pdo->query('SELECT * FROM upload_batches ORDER BY id')->fetchAll(PDO::FETCH_ASSOC);
    $beforeProjects=$pdo->query('SELECT * FROM projects ORDER BY id')->fetchAll(PDO::FETCH_ASSOC);
    $beforeAnalysis=$pdo->query('SELECT * FROM ai_analysis ORDER BY id')->fetchAll(PDO::FETCH_ASSOC);
    [$status,$body]=postSnapshot(['projects'=>[['name'=>'unsafe','department'=>'dept','link'=>'https://example.test/issues/78']], 'meta'=>['rmFilename'=>str_repeat('x',256)]]);
    check($status!==200 && empty($body['ok']), 'oversize metadata fails rather than being truncated');
    check($beforeBatches===$pdo->query('SELECT * FROM upload_batches ORDER BY id')->fetchAll(PDO::FETCH_ASSOC) && $beforeProjects===$pdo->query('SELECT * FROM projects ORDER BY id')->fetchAll(PDO::FETCH_ASSOC) && $beforeAnalysis===$pdo->query('SELECT * FROM ai_analysis ORDER BY id')->fetchAll(PDO::FETCH_ASSOC), 'oversize metadata leaves all tables unchanged');
    $pdo->exec('DELETE FROM ai_analysis'); $pdo->exec('DELETE FROM projects'); $pdo->exec('DELETE FROM upload_batches');
    $pdo->exec("INSERT INTO upload_batches (rm_filename) VALUES ('historic.xlsx')");
    $seedBatch=(int)$pdo->lastInsertId();
    $pdo->exec("INSERT INTO projects (batch_id,rm_id,name,department,tags,ai_verdict,ai_reasoning,non_material_effect) VALUES ($seedBatch,1,'one','dept','keep','historic','historic reasoning','historic effect')");
    $seedProject=(int)$pdo->lastInsertId();
    $pdo->exec($stand ? "INSERT INTO ai_analysis (batch_id,project_id,rm_id,col_name,col_value) VALUES ($seedBatch,$seedProject,1,'old','historic analysis')" : "INSERT INTO ai_analysis (rm_id,col_name,col_value) VALUES (1,'old','historic analysis')");
    $before=$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC);
    [$status,$body,$raw]=postSnapshot(['projects'=>[['name'=>'bad','department'=>'dept','link'=>'invalid']]]);
    check($status===400 && isset($body['ok']) && $body['ok']===false, "invalid ID rejected (HTTP $status, body $raw)");
    check($before===$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC), 'invalid ID leaves all rows unchanged');
    [$status,$body,$raw]=postSnapshot(['projects'=>[['name'=>'updated','department'=>'dept','link'=>'https://example.test/issues/1'],['name'=>'new','department'=>'dept','link'=>'https://example.test/issues/2','tags'=>'new-tag']]]);
    check($status===200 && !empty($body['ok']), 'valid snapshot accepted');
    $tags=$pdo->query('SELECT rm_id,tags FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_KEY_PAIR);
    check($tags[1]==='keep', 'omitted tags preserve stored value');
    check($pdo->query('SELECT non_material_effect FROM projects WHERE rm_id=1')->fetchColumn()==='historic effect', 'omitted non-material effect preserves stored value');
    $ai=$pdo->query('SELECT ai_verdict,ai_reasoning FROM projects WHERE rm_id=1')->fetch(PDO::FETCH_ASSOC);
    check($ai['ai_verdict']==='historic' && $ai['ai_reasoning']==='historic reasoning', 'omitted AI retains existing enrichment');
    check($tags[2]==='new-tag', 'new row retains provided tags');
    check($body['inserted']===1 && $body['updated']===1 && $body['totalProcessed']===2, 'insert and update counts');
    [$status,$body]=postSnapshot(['projects'=>[['name'=>'one changed','department'=>'dept','link'=>'https://example.test/issues/1','nonMaterialEffect'=>'updated effect'],['name'=>'two','department'=>'dept','link'=>'https://example.test/issues/2','nonMaterialEffect'=>'new effect']]]);
    $effects=$pdo->query('SELECT rm_id,non_material_effect FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_KEY_PAIR);
    check($status===200 && $effects[1]==='updated effect' && $effects[2]==='new effect', 'provided nonempty effects update existing rows');
    [$status,$body]=postSnapshot(['projects'=>[['name'=>'one null','department'=>'dept','link'=>'https://example.test/issues/1','nonMaterialEffect'=>null],['name'=>'two empty','department'=>'dept','link'=>'https://example.test/issues/2','nonMaterialEffect'=>'']]]);
    $effects=$pdo->query('SELECT rm_id,non_material_effect FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_KEY_PAIR);
    check($status===200 && $effects[1]==='updated effect' && $effects[2]==='', 'null preserves effect while explicit empty clears it');
    [$status,$body]=postSnapshot(['projects'=>[['name'=>'only two','department'=>'dept','link'=>'https://example.test/issues/2','tags'=>'changed']], 'aiData'=>['2'=>['new'=>'new analysis']]]);
    $rows=$pdo->query('SELECT rm_id,name,tags,is_deleted FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC);
    check($status===200 && (int)$rows[0]['is_deleted']===1 && (int)$rows[1]['is_deleted']===0, 'absent row soft-excluded');
    check($rows[1]['tags']==='changed', 'explicit tags update');
    $excluded=json_decode(file_get_contents("http://127.0.0.1:$port/projects.php"),true);
    check(!isset($excluded['aiData'][1]), 'excluded project analysis hidden from GET');
    [$status,$body]=postSnapshot(['projects'=>[['name'=>'one returns','department'=>'dept','link'=>'https://example.test/issues/1'],['name'=>'three','department'=>'dept','link'=>'https://example.test/issues/3','nonMaterialEffect'=>'inserted effect']]]);
    $returned=json_decode(file_get_contents("http://127.0.0.1:$port/projects.php"),true);
    check(($returned['aiData'][1]['old'] ?? null)==='historic analysis', 'restored project returns retained historic AI analysis via GET');
    $restoredProject = array_values(array_filter($returned['projects'], fn($p) => (int)$p['rmId']===1))[0];
    check($restoredProject['nonMaterialEffect']==='updated effect' && $restoredProject['aiVerdict']==='historic' && $restoredProject['aiReasoning']==='historic reasoning', 'restoration exposes preserved effect and AI verdict/reasoning via GET');
    $rows=$pdo->query('SELECT rm_id,name,tags,is_deleted FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC);
    check($status===200 && $body['restored']===1 && (int)$rows[0]['is_deleted']===0 && $rows[0]['tags']==='keep', 'reactivation retains tags');
    check($rows[2]['tags']==='', 'new row without tags uses deployed default');
    check($pdo->query('SELECT non_material_effect FROM projects WHERE rm_id=3')->fetchColumn()==='inserted effect', 'new row retains provided non-material effect');
    check($pdo->query('SELECT non_material_effect FROM projects WHERE rm_id=1')->fetchColumn()==='updated effect', 'restored project retains omitted non-material effect');
    [$status,$body]=postSnapshot(['projects'=>[['name'=>'only three','department'=>'dept','link'=>'https://example.test/issues/3']]]);
    $old=$pdo->query("SELECT col_value,is_deleted,deleted_at FROM ai_analysis WHERE rm_id=1 AND col_name='old'")->fetch(PDO::FETCH_ASSOC);
    check($status===200 && $old['col_value']==='historic analysis' && (int)$old['is_deleted']===1 && $old['deleted_at']!==null, 'omitted aiData excludes but retains absent analysis');
    $beforeOutside=$pdo->query('SELECT * FROM ai_analysis WHERE rm_id IN (1,99) ORDER BY rm_id,col_name')->fetchAll(PDO::FETCH_ASSOC);
    [$status,$body]=postSnapshot(['projects'=>[['name'=>'three','department'=>'dept','link'=>'https://example.test/issues/3']], 'aiData'=>['1'=>['old'=>'overwrite outside','extra'=>'absent project analysis'], '99'=>['extra'=>'unknown project analysis']]]);
    $afterOutside=$pdo->query('SELECT * FROM ai_analysis WHERE rm_id IN (1,99) ORDER BY rm_id,col_name')->fetchAll(PDO::FETCH_ASSOC);
    check($status===200 && $beforeOutside===$afterOutside, 'AI outside snapshot is ignored without mutating unrelated analysis');
    [$status,$body]=postSnapshot(['projects'=>[['name'=>'one again','department'=>'dept','link'=>'https://example.test/issues/1'],['name'=>'three','department'=>'dept','link'=>'https://example.test/issues/3']], 'aiData'=>['1'=>['extra'=>'updated analysis']]]);
    $returned=json_decode(file_get_contents("http://127.0.0.1:$port/projects.php"),true);
    check($status===200 && ($returned['aiData'][1]['old'] ?? null)==='historic analysis' && ($returned['aiData'][1]['extra'] ?? null)==='updated analysis', 'restoration with partial AI data returns retained and updated analysis');
    $old=$pdo->query("SELECT is_deleted,deleted_at FROM ai_analysis WHERE rm_id=1 AND col_name='old'")->fetch(PDO::FETCH_ASSOC);
    check((int)$old['is_deleted']===0 && $old['deleted_at']===null, 'restored AI clears deletion metadata');
    $valid=['name'=>'one','department'=>'dept','link'=>'https://example.test/issues/1'];
    $invalidCases=[[], [42], [$valid,$valid], [$valid,['name'=>'broken','department'=>'dept','link'=>'https://example.test/issues/1.2']], [$valid,['name'=>'broken','department'=>'dept','link'=>'https://example.test/issues/2147483648']], [$valid,42], [$valid,['name'=>'broken','department'=>'dept','link'=>'https://example.test/issues/0']]];
    foreach ($invalidCases as $case) {
        $before=$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC);
        [$status,$body,$raw]=postSnapshot(['projects'=>$case]);
        check($status===400 && isset($body['ok']) && !$body['ok'], 'invalid snapshot rejected');
        check($before===$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC), 'invalid snapshot has no writes');
    }
    $before=$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC);
    [$status,$body]=postSnapshot(['projects'=>[$valid], 'aiData'=>['oops'=>['verdict'=>'ok']]]);
    check($status===400 && isset($body['ok']) && !$body['ok'], 'invalid AI ID rejected');
    check($before===$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC), 'invalid AI ID leaves snapshot unchanged');
    $lockName='transai.snapshot.'.sha1($db);
    $lock=$pdo->prepare('SELECT GET_LOCK(?,0)'); $lock->execute([$lockName]);
    check((int)$lock->fetchColumn()===1, 'test holds snapshot lock');
    $before=$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC);
    $lockedAi=$pdo->query('SELECT * FROM ai_analysis ORDER BY id')->fetchAll(PDO::FETCH_ASSOC);
    $lockedBatches=$pdo->query('SELECT * FROM upload_batches ORDER BY id')->fetchAll(PDO::FETCH_ASSOC);
    [$status,$body]=postSnapshot(['projects'=>[['name'=>'one','department'=>'dept','link'=>'https://example.test/issues/1']]]);
    check($status===409 && isset($body['ok']) && !$body['ok'], 'concurrent snapshot refused while lock held');
    check($before===$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC), 'lock contention leaves snapshot unchanged');
    check($lockedAi===$pdo->query('SELECT * FROM ai_analysis ORDER BY id')->fetchAll(PDO::FETCH_ASSOC) && $lockedBatches===$pdo->query('SELECT * FROM upload_batches ORDER BY id')->fetchAll(PDO::FETCH_ASSOC), 'lock contention leaves AI and batches unchanged');
    $release=$pdo->prepare('SELECT RELEASE_LOCK(?)'); $release->execute([$lockName]);
    $pdo->exec("INSERT INTO projects (batch_id,rm_id,name,department,tags) VALUES ($seedBatch,5,'will exclude','dept','five')");
    $seedFive=(int)$pdo->lastInsertId();
    $pdo->exec($stand ? "INSERT INTO ai_analysis (batch_id,project_id,rm_id,col_name,col_value) VALUES ($seedBatch,$seedFive,5,'old','five analysis')" : "INSERT INTO ai_analysis (rm_id,col_name,col_value) VALUES (5,'old','five analysis')");
    $pdo->exec("CREATE TRIGGER fail_insert BEFORE INSERT ON projects FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='forced rollback'");
    $before=$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC);
    $beforeAi=$pdo->query('SELECT * FROM ai_analysis ORDER BY rm_id,col_name')->fetchAll(PDO::FETCH_ASSOC);
    $beforeBatches=$pdo->query('SELECT * FROM upload_batches ORDER BY id')->fetchAll(PDO::FETCH_ASSOC);
    [$status,$body]=postSnapshot(['projects'=>[['name'=>'changed','department'=>'dept','link'=>'https://example.test/issues/1'],['name'=>'failure','department'=>'dept','link'=>'https://example.test/issues/4']], 'aiData'=>['1'=>['new'=>'analysis']]]);
    check($status===500 && isset($body['ok']) && !$body['ok'], 'forced failure reported');
    check($before===$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC), 'forced failure rolls back exclusions and updates');
    check($beforeAi===$pdo->query('SELECT * FROM ai_analysis ORDER BY rm_id,col_name')->fetchAll(PDO::FETCH_ASSOC), 'forced failure leaves AI rows unchanged');
    check($beforeBatches===$pdo->query('SELECT * FROM upload_batches ORDER BY id')->fetchAll(PDO::FETCH_ASSOC), 'project failure rolls back batch');
    $pdo->exec('DROP TRIGGER fail_insert');
    $pdo->exec("CREATE TRIGGER fail_ai BEFORE INSERT ON ai_analysis FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='forced AI rollback'");
    [$status,$body]=postSnapshot(['projects'=>[['name'=>'changed again','department'=>'dept','link'=>'https://example.test/issues/1'],['name'=>'new six','department'=>'dept','link'=>'https://example.test/issues/6']], 'aiData'=>['1'=>['new'=>'analysis']]]);
    check($status===500 && isset($body['ok']) && !$body['ok'], 'AI write failure reported');
    check($before===$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC), 'AI failure rolls back insert update and exclude');
    check($beforeAi===$pdo->query('SELECT * FROM ai_analysis ORDER BY rm_id,col_name')->fetchAll(PDO::FETCH_ASSOC), 'AI failure rolls back AI rows');
    check($beforeBatches===$pdo->query('SELECT * FROM upload_batches ORDER BY id')->fetchAll(PDO::FETCH_ASSOC), 'AI failure rolls back batch');
    $pdo->exec('DROP TRIGGER fail_ai');
    [$status,$body]=postSnapshot(['projects'=>[['name'=>'AI updated','department'=>'dept','link'=>'https://example.test/issues/1']], 'aiData'=>['1'=>['assessment'=>'рекомендуется']]]);
    $ai=$pdo->query('SELECT ai_verdict FROM projects WHERE rm_id=1')->fetchColumn();
    $analysis=$pdo->query("SELECT col_value FROM ai_analysis WHERE rm_id=1 AND col_name='assessment'")->fetchColumn();
    check($status===200 && !empty($body['ok']) && $ai==='рекомендован к внедрению' && $analysis==='рекомендуется', 'provided AI data retains deployed write semantics');
    $full = [
        'link'=>'https://example.test/issues/21', 'name'=>'Full A', 'topic'=>'Topic A', 'department'=>'Department A',
        'startDate'=>'2025-01-02', 'endDate'=>'2025-12-30', 'effects'=>'Effects A', 'effectType'=>'Type A',
        'effectAmount'=>'11.12', 'laborRelease'=>'12.13', 'reductionPlan'=>'13.14', 'mingos'=>'Да',
        'costFOT'=>'14.15', 'costDirect'=>'15.16', 'costInfra'=>'16.17', 'costTotal'=>'17.18',
        'economicEffect'=>'18.19', 'delta'=>'-19.20', 'nonMaterialEffect'=>'Effect A',
        'rmStatus'=>'RM A', 'dbStatus'=>'DB A', 'dbLeader'=>'Leader A', 'dbResponsible'=>'Responsible A',
        'laborClaimed'=>'20.21', 'reductionActual'=>'21.22', 'releaseOther'=>'22.23',
        'reductionDate'=>'2025-08-01', 'createdDate'=>'2024-04-03', 'updatedDate'=>'2025-05-04', 'tags'=>'Tag A',
    ];
    function assertRoundTrip($expected, $phase) {
        global $pdo, $port;
        $response=json_decode(file_get_contents("http://127.0.0.1:$port/projects.php"),true);
        $matched=array_values(array_filter($response['projects'], fn($p) => (int)$p['rmId']===21));
        check(count($matched)===1, "$phase project visible in GET");
        foreach ($expected as $key=>$value) {
            check(array_key_exists($key,$matched[0]) && (string)$matched[0][$key]===(string)$value, "$phase round-trip $key");
        }
        check($pdo->query('SELECT tags FROM projects WHERE rm_id=21')->fetchColumn()===$expected['tags'], "$phase stored tags");
    }
    [$status,$body]=postSnapshot(['projects'=>[$full], 'aiData'=>['21'=>['assessment'=>'рекомендуется','extra'=>'value A']]]);
    check($status===200 && $body['inserted']===1, 'complete project inserted');
    assertRoundTrip($full, 'insert');
    $before=$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC);
    $beforeAi=$pdo->query('SELECT * FROM ai_analysis ORDER BY rm_id,col_name')->fetchAll(PDO::FETCH_ASSOC);
    foreach ($full as $field=>$value) {
        if (in_array($field, ['nonMaterialEffect','tags'], true)) continue;
        $incomplete=$full;
        unset($incomplete[$field]);
        $changedFirst=$full; $changedFirst['link']='https://example.test/issues/22';
        [$status,$body]=postSnapshot(['projects'=>[$changedFirst, $incomplete], 'aiData'=>['21'=>['assessment'=>'overwrite']]], false);
        check($status===400 && isset($body['ok']) && !$body['ok'], "missing $field rejected before snapshot writes");
        check($before===$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC) && $beforeAi===$pdo->query('SELECT * FROM ai_analysis ORDER BY rm_id,col_name')->fetchAll(PDO::FETCH_ASSOC), "missing $field leaves projects and AI unchanged");
    }
    foreach (['topic'=>null, 'effectAmount'=>null, 'laborRelease'=>'not a number'] as $field=>$value) {
        $invalid=$full; $invalid[$field]=$value;
        [$status,$body]=postSnapshot(['projects'=>[$invalid]], false);
        check($status===400 && isset($body['ok']) && !$body['ok'], "malformed $field rejected");
        check($before===$pdo->query('SELECT * FROM projects ORDER BY rm_id')->fetchAll(PDO::FETCH_ASSOC) && $beforeAi===$pdo->query('SELECT * FROM ai_analysis ORDER BY rm_id,col_name')->fetchAll(PDO::FETCH_ASSOC), "malformed $field leaves rows unchanged");
    }
    $changed=$full;
    foreach (['name','topic','department','effects','effectType','nonMaterialEffect','rmStatus','dbStatus','dbLeader','dbResponsible','tags'] as $field) $changed[$field].=' changed';
    foreach (['effectAmount','laborRelease','reductionPlan','costFOT','costDirect','costInfra','costTotal','economicEffect','delta','laborClaimed','reductionActual','releaseOther'] as $field) $changed[$field]='42.43';
    foreach (['startDate','endDate','reductionDate','createdDate','updatedDate'] as $field) $changed[$field]='2026-06-07';
    $changed['mingos']='Нет';
    [$status,$body]=postSnapshot(['projects'=>[$changed]]);
    check($status===200 && $body['updated']===1, 'complete project updated');
    assertRoundTrip($changed, 'update');
    [$status,$body]=postSnapshot(['projects'=>[$valid]]);
    check($status===200, 'complete project excluded');
    [$status,$body]=postSnapshot(['projects'=>[$changed], 'aiData'=>['21'=>['extra'=>'value B']]]);
    check($status===200 && $body['restored']===1, 'complete project restored');
    assertRoundTrip($changed, 'restore');
    $response=json_decode(file_get_contents("http://127.0.0.1:$port/projects.php"),true);
    check(($response['aiData'][21]['assessment'] ?? null)==='рекомендуется' && ($response['aiData'][21]['extra'] ?? null)==='value B', 'restore round-trips retained and updated AI columns');

    $context=stream_context_create(['http'=>['method'=>'POST','header'=>"Content-Type: application/json\r\n",'content'=>'{','ignore_errors'=>true]]);
    $malformed=file_get_contents("http://127.0.0.1:$port/upload.php",false,$context);
    check((int)substr($http_response_header[0],9,3)===400 && json_decode($malformed,true)['ok']===false, 'malformed JSON returns structured HTTP 400');
} finally {
    if (is_resource($server)) { proc_terminate($server); proc_close($server); }
    $pdo->exec("DROP DATABASE IF EXISTS `$db`");
    foreach (glob($dir.'/*') ?: [] as $f) unlink($f);
    rmdir($dir);
}
