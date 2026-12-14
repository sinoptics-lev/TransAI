<?php
/** Capability contract: local HTTP, deliberately unavailable database. */
$base = str_replace('\\', '/', getenv('TMPDIR') ?: '');
if (!$base || !is_dir($base)) throw new RuntimeException('TMPDIR must be an existing scratch directory');
$dir = $base . '/transai_cap_' . bin2hex(random_bytes(6));
mkdir($dir);
$server = null;
try {
    copy(__DIR__ . '/../../api/upload.php', $dir . '/upload.php');
    file_put_contents($dir . '/config.php', <<<'PHP'
<?php
function getDbConnection() { throw new RuntimeException('DB access forbidden for capability request'); }
function errorResponse($message, $status) { http_response_code($status); header('Content-Type: application/json'); echo json_encode(['ok'=>false,'error'=>$message]); exit; }
function successResponse($data) { header('Content-Type: application/json'); echo json_encode(array_merge(['ok'=>true], $data)); exit; }
PHP);
    $sock = stream_socket_server('tcp://127.0.0.1:0', $errno, $errstr);
    if (!$sock) throw new RuntimeException($errstr);
    $port = (int)substr(strrchr(stream_socket_get_name($sock, false), ':'), 1);
    fclose($sock);
    $server = proc_open([PHP_BINARY, '-S', "127.0.0.1:$port", '-t', $dir], [0=>['pipe','r'],1=>['file',$dir.'/server.log','a'],2=>['file',$dir.'/server.log','a']], $pipes);
    if (!is_resource($server)) throw new RuntimeException('PHP server did not start');
    $ready = false;
    for ($i=0;$i<50;$i++) { $s=@fsockopen('127.0.0.1',$port,$errno,$errstr,0.1); if ($s) { fclose($s); $ready=true; break; } usleep(100000); }
    if (!$ready) throw new RuntimeException('PHP server not ready');
    $ctx=stream_context_create(['http'=>['ignore_errors'=>true,'timeout'=>5]]);
    $body=file_get_contents("http://127.0.0.1:$port/upload.php?capabilities=1", false, $ctx);
    $status=(int)substr($http_response_header[0],9,3);
    if ($status!==200 || $body!=='{"ok":true,"capabilities":{"snapshotImport":"safe-v1"}}') throw new RuntimeException("Capability contract failed: HTTP $status, body $body");
    echo "PASS exact capability contract without database\n";
    $body=file_get_contents("http://127.0.0.1:$port/upload.php", false, $ctx);
    $status=(int)substr($http_response_header[0],9,3);
    if ($status!==405) throw new RuntimeException("Ordinary GET must remain unsupported: HTTP $status, body $body");
    echo "PASS ordinary GET rejected\n";
} finally {
    if (is_resource($server)) { proc_terminate($server); proc_close($server); }
    foreach (glob($dir.'/*') ?: [] as $f) unlink($f);
    rmdir($dir);
}