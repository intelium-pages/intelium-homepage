<?php
// Intelium · e-mails do formulário de contato (só produção, Hostinger).
//
// O site chama este endereço depois de gravar o contato no Neon. Ele envia,
// pela caixa comercial@intelium.ai (Microsoft 365, Microsoft Graph):
//   1. a mensagem do visitante para a própria caixa (Reply-To = visitante);
//   2. um agradecimento automático para o visitante.
//
// Nenhum segredo fica neste arquivo nem no repositório. As credenciais do
// aplicativo (Entra ID) usam os nomes do padrão do grupo (AZURE_TENANT_ID,
// AZURE_CLIENT_ID, AZURE_CLIENT_SECRET, GRAPH_SENDER, CONTACT_TO) e ficam em
// variáveis de ambiente ou em intelium-mail.config.php, UMA PASTA ACIMA de
// public_html, fora do alcance do navegador. Modelo: contato-email.config.example.php.
//
// GET  -> {"ok":true,"configured":true|false,"storage":true|false}   (para conferir a instalação)
// O campo-armadilha do formulário (website) é tratado no navegador: quando vem
// preenchido, o site nem grava o contato nem chama este endereço.
// POST -> JSON {nome,email,empresa,cargo,assunto,mensagem,idioma,pagina}

declare(strict_types=1);

const ALLOWED_ORIGINS = ['https://intelium.ai', 'https://www.intelium.ai'];
const SUBJECTS = [
    'foundation' => 'Streaming Foundation',
    'fde'        => 'Squad FDE',
    'assessment' => 'Assessment / Health Check',
    'legacy'     => 'Legacy Modernization',
    'ai'         => 'Real-Time AI/ML',
    'bolsa'      => 'Bolsa de Especialistas',
    'convite'    => 'Eventos · convite executivo',
    'labs'       => 'Intelium Labs',
    'academy'    => 'Intelium Academy',
    'outro'      => 'Outro',
];
// Mesma lista do lead-api.js: o formulário só aceita e-mail corporativo.
const PERSONAL = ['gmail.com','googlemail.com','gmail.com.br','hotmail.com','hotmail.com.br','outlook.com','outlook.com.br','live.com','live.com.br','msn.com','yahoo.com','yahoo.com.br','ymail.com','rocketmail.com','icloud.com','me.com','mac.com','aol.com','uol.com.br','bol.com.br','terra.com.br','ig.com.br','globo.com','globomail.com','r7.com','zipmail.com.br','oi.com.br','protonmail.com','proton.me','pm.me','tutanota.com','tuta.io','gmx.com','gmx.net','mail.com','zoho.com','yandex.com','yandex.ru','mail.ru','hey.com','qq.com','163.com','126.com','yopmail.com','mailinator.com','guerrillamail.com','temp-mail.org','10minutemail.com','sharklasers.com','trashmail.com'];

// Limites por hora. O agradecimento vai para um endereço digitado por um
// visitante, então o volume é contido aqui para o endereço não virar meio de spam.
const LIMIT_PER_IP = 10;
const LIMIT_PER_EMAIL = 2;
const LIMIT_GLOBAL = 40;
const WINDOW = 3600;

function respond(int $status, array $body): never
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    header('X-Robots-Tag: noindex');
    echo json_encode($body, JSON_UNESCAPED_UNICODE);
    exit;
}

function load_config(): ?array
{
    $path = getenv('INTELIUM_MAIL_CONFIG') ?: dirname((string) ($_SERVER['DOCUMENT_ROOT'] ?? '')) . '/intelium-mail.config.php';
    $file = is_file($path) ? require $path : [];
    if (!is_array($file)) $file = [];
    $cfg = ['_dir' => dirname($path), 'dry_run' => !empty($file['dry_run']), 'allowed_origins' => $file['allowed_origins'] ?? null];
    // Mesmos nomes do padrão do grupo (rota /api/contact dos sites em Next):
    // variável de ambiente primeiro, arquivo de credenciais depois.
    foreach (['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'GRAPH_SENDER', 'CONTACT_TO'] as $k) {
        $v = getenv($k);
        if ($v === false || $v === '') $v = $file[$k] ?? '';
        $cfg[$k] = is_string($v) ? trim($v) : '';
    }
    if (!$cfg['dry_run'] && ($cfg['AZURE_TENANT_ID'] === '' || $cfg['AZURE_CLIENT_ID'] === '' || $cfg['AZURE_CLIENT_SECRET'] === '')) return null;
    if ($cfg['GRAPH_SENDER'] === '') $cfg['GRAPH_SENDER'] = 'comercial@intelium.ai';
    if ($cfg['CONTACT_TO'] === '') $cfg['CONTACT_TO'] = $cfg['GRAPH_SENDER'];
    return $cfg;
}

function data_dir(array $cfg): string
{
    $dir = $cfg['_dir'] . '/intelium-mail-data';
    if (!is_dir($dir)) @mkdir($dir, 0700, true);
    return $dir;
}

function log_line(array $cfg, string $line): void
{
    @file_put_contents(data_dir($cfg) . '/mail.log', gmdate('c') . ' ' . $line . "\n", FILE_APPEND | LOCK_EX);
}

// Texto de uma linha: sem quebras nem caracteres de controle, tamanho limitado.
function line(mixed $v, int $max): string
{
    if (!is_string($v)) return '';
    $v = preg_replace('/[\x00-\x1F\x7F]+/u', ' ', $v) ?? '';
    return mb_substr(trim($v), 0, $max);
}

function is_personal(string $email): bool
{
    $domain = strtolower(substr(strrchr($email, '@') ?: '', 1));
    foreach (PERSONAL as $p) {
        if ($domain === $p || str_ends_with($domain, '.' . $p)) return true;
    }
    return false;
}

// Conta uma tentativa na janela; devolve false quando o limite já foi atingido.
function allow(array $cfg, string $key, int $max): bool
{
    $file = data_dir($cfg) . '/rl-' . hash('sha256', $key) . '.json';
    if (random_int(1, 50) === 1) { // limpeza ocasional dos contadores antigos
        foreach (glob(data_dir($cfg) . '/rl-*.json') ?: [] as $old) {
            if (@filemtime($old) < time() - 86400) @unlink($old);
        }
    }
    $fh = @fopen($file, 'c+');
    if (!$fh) {
        // Sem onde contar, não envia: o agradecimento vai para um endereço digitado
        // pelo visitante, e sem limite o endereço viraria meio de spam. O contato
        // continua gravado no Neon. O GET deste endereço mostra "storage": false.
        error_log('intelium contato-email: pasta de dados sem escrita (' . data_dir($cfg) . '), envio recusado');
        return false;
    }
    flock($fh, LOCK_EX);
    $now = time();
    $hits = json_decode(stream_get_contents($fh) ?: '[]', true);
    $hits = array_values(array_filter(is_array($hits) ? $hits : [], fn ($t) => is_int($t) && $t > $now - WINDOW));
    $ok = count($hits) < $max;
    if ($ok) $hits[] = $now;
    ftruncate($fh, 0);
    rewind($fh);
    fwrite($fh, json_encode($hits));
    flock($fh, LOCK_UN);
    fclose($fh);
    return $ok;
}

function http_post(string $url, array $headers, string $body): array
{
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => $body,
        CURLOPT_HTTPHEADER => $headers,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CONNECTTIMEOUT => 5,
        CURLOPT_TIMEOUT => 15,
    ]);
    $out = curl_exec($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    curl_close($ch);
    return [$status, is_string($out) ? $out : ''];
}

function graph_token(array $cfg): ?string
{
    $cache = data_dir($cfg) . '/token.json';
    $c = is_file($cache) ? json_decode((string) file_get_contents($cache), true) : null;
    if (is_array($c) && ($c['exp'] ?? 0) > time() + 120 && !empty($c['token'])) return $c['token'];
    [$status, $out] = http_post(
        'https://login.microsoftonline.com/' . rawurlencode($cfg['AZURE_TENANT_ID']) . '/oauth2/v2.0/token',
        ['Content-Type: application/x-www-form-urlencoded'],
        http_build_query([
            'grant_type' => 'client_credentials',
            'client_id' => $cfg['AZURE_CLIENT_ID'],
            'client_secret' => $cfg['AZURE_CLIENT_SECRET'],
            'scope' => 'https://graph.microsoft.com/.default',
        ])
    );
    $j = json_decode($out, true);
    if ($status !== 200 || empty($j['access_token'])) {
        log_line($cfg, 'token status=' . $status . ' error=' . line($j['error'] ?? '', 80));
        return null;
    }
    @file_put_contents($cache, json_encode(['token' => $j['access_token'], 'exp' => time() + (int) ($j['expires_in'] ?? 3000)]), LOCK_EX);
    @chmod($cache, 0600);
    return $j['access_token'];
}

function send_mail(array $cfg, string $to, string $subject, string $text, ?string $replyTo, string $what): bool
{
    if (!empty($cfg['dry_run'])) {
        log_line($cfg, 'DRY ' . $what . ' ' . json_encode(['to' => $to, 'replyTo' => $replyTo, 'subject' => $subject, 'text' => $text], JSON_UNESCAPED_UNICODE));
        return true;
    }
    $token = graph_token($cfg);
    if ($token === null) return false;
    $message = [
        'subject' => $subject,
        'body' => ['contentType' => 'Text', 'content' => $text],
        'toRecipients' => [['emailAddress' => ['address' => $to]]],
    ];
    if ($replyTo !== null) $message['replyTo'] = [['emailAddress' => ['address' => $replyTo]]];
    [$status, $out] = http_post(
        'https://graph.microsoft.com/v1.0/users/' . rawurlencode($cfg['GRAPH_SENDER']) . '/sendMail',
        ['Authorization: Bearer ' . $token, 'Content-Type: application/json'],
        json_encode(['message' => $message, 'saveToSentItems' => true], JSON_UNESCAPED_UNICODE)
    );
    if ($status === 202) return true;
    $j = json_decode($out, true);
    log_line($cfg, 'send ' . $what . ' status=' . $status . ' error=' . line($j['error']['code'] ?? '', 80));
    return false;
}

// Primeiro nome para a saudação. Só letras: o nome vem do visitante e não pode
// carregar links nem texto de terceiros para dentro do agradecimento.
function first_name(string $nome): string
{
    $first = explode(' ', $nome)[0] ?? '';
    return preg_match('/^[\p{L}][\p{L}\'-]{1,39}$/u', $first) ? $first : '';
}

function thanks(string $lang, string $nome): array
{
    $n = first_name($nome);
    if ($lang === 'en') {
        return ['We received your message | Intelium', implode("\n", [
            $n !== '' ? "Hello, $n." : 'Hello.',
            '',
            'Thank you for contacting Intelium. We have received your message and our commercial team will get back to you shortly.',
            '',
            'If you would like to add any detail in the meantime, just reply to this email.',
            '',
            'Best regards,',
            'Commercial Team · Intelium',
            'comercial@intelium.ai · +55 (11) 2844-8000',
            'https://intelium.ai/en/',
        ])];
    }
    return ['Recebemos seu contato | Intelium', implode("\n", [
        $n !== '' ? "Olá, $n." : 'Olá.',
        '',
        'Obrigado por entrar em contato com a Intelium. Recebemos sua mensagem e nosso time comercial vai retornar em breve.',
        '',
        'Se quiser adiantar algum detalhe, é só responder a este e-mail.',
        '',
        'Atenciosamente,',
        'Time Comercial · Intelium',
        'comercial@intelium.ai · +55 (11) 2844-8000',
        'https://intelium.ai',
    ])];
}

// ── Entrada ──────────────────────────────────────────────
$cfg = load_config();
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if ($method === 'GET') respond(200, ['ok' => true, 'configured' => $cfg !== null, 'storage' => $cfg !== null && is_dir(data_dir($cfg)) && is_writable(data_dir($cfg))]);
if ($method !== 'POST') respond(405, ['ok' => false, 'error' => 'method']);

$origins = array_merge(ALLOWED_ORIGINS, is_array($cfg['allowed_origins'] ?? null) ? $cfg['allowed_origins'] : []);
if (!in_array($_SERVER['HTTP_ORIGIN'] ?? '', $origins, true)) respond(403, ['ok' => false, 'error' => 'origin']);
if ($cfg === null) respond(503, ['ok' => false, 'error' => 'not_configured']);

$raw = file_get_contents('php://input', false, null, 0, 16001);
if ($raw === false || strlen($raw) > 16000) respond(413, ['ok' => false, 'error' => 'too_large']);
$b = json_decode($raw, true);
if (!is_array($b)) respond(400, ['ok' => false, 'error' => 'bad_json']);

$email = strtolower(line($b['email'] ?? null, 200));
if (!preg_match('/^[^@\s]+@[^@\s]+\.[^@\s]+$/', $email) || filter_var($email, FILTER_VALIDATE_EMAIL) === false) respond(422, ['ok' => false, 'error' => 'invalid_email']);
if (is_personal($email)) respond(422, ['ok' => false, 'error' => 'personal_email']);

$nome = line($b['nome'] ?? null, 120);
$assunto = is_string($b['assunto'] ?? null) && isset(SUBJECTS[$b['assunto']]) ? $b['assunto'] : '';
if (mb_strlen($nome) < 2 || $assunto === '') respond(422, ['ok' => false, 'error' => 'invalid_fields']);
$empresa = line($b['empresa'] ?? null, 160);
$cargo = line($b['cargo'] ?? null, 120);
$pagina = line($b['pagina'] ?? null, 300);
$lang = ($b['idioma'] ?? '') === 'en' ? 'en' : 'pt-BR';
$mensagem = is_string($b['mensagem'] ?? null) ? mb_substr(trim(preg_replace('/[^\P{C}\n\t]+/u', '', $b['mensagem']) ?? ''), 0, 4000) : '';

$ip = (string) ($_SERVER['REMOTE_ADDR'] ?? '');
if (!allow($cfg, 'ip:' . $ip, LIMIT_PER_IP) || !allow($cfg, 'email:' . $email, LIMIT_PER_EMAIL) || !allow($cfg, 'global', LIMIT_GLOBAL)) {
    log_line($cfg, 'rate_limited');
    respond(429, ['ok' => false, 'error' => 'rate_limited']);
}

// ── 1. Cópia para a caixa comercial ──────────────────────
$subject = '[Site] ' . SUBJECTS[$assunto] . ' · ' . $nome . ($empresa !== '' ? ' (' . $empresa . ')' : '');
$body = implode("\n", [
    'Novo contato pelo site intelium.ai',
    '',
    'Nome:     ' . $nome,
    'E-mail:   ' . $email,
    'Empresa:  ' . ($empresa !== '' ? $empresa : '-'),
    'Cargo:    ' . ($cargo !== '' ? $cargo : '-'),
    'Assunto:  ' . SUBJECTS[$assunto],
    'Idioma:   ' . $lang,
    'Página:   ' . ($pagina !== '' ? $pagina : '-'),
    '',
    'Mensagem:',
    $mensagem !== '' ? $mensagem : '(sem mensagem)',
    '',
    '--',
    'Responder a este e-mail responde direto ao visitante. O contato também está gravado no banco do site.',
]);
if (!send_mail($cfg, $cfg['CONTACT_TO'], $subject, $body, $email, 'notify')) respond(502, ['ok' => false, 'error' => 'send_failed']);

// ── 2. Agradecimento ao visitante ────────────────────────
[$tSubject, $tBody] = thanks($lang, $nome);
$thanked = send_mail($cfg, $email, $tSubject, $tBody, $cfg['CONTACT_TO'], 'thanks');

respond(200, ['ok' => true, 'thanked' => $thanked]);
