<?php
// Modelo do arquivo de credenciais do endpoint de e-mail do formulário de contato.
// Mesmos nomes das variáveis de ambiente usadas nos sites em Next do grupo.
//
// Na Hostinger, copie para UMA PASTA ACIMA de public_html com o nome
//   intelium-mail.config.php
// (ex.: /home/uXXXXXXX/domains/intelium.ai/intelium-mail.config.php), permissão 600.
// Ali o arquivo não é servido pelo site nem apagado a cada publicação.
// NUNCA coloque o arquivo preenchido no repositório.

return [
    // Entra ID · App registration com a permissão de aplicativo Mail.Send,
    // limitada à caixa remetente por uma Application Access Policy.
    'AZURE_TENANT_ID'     => '00000000-0000-0000-0000-000000000000',
    'AZURE_CLIENT_ID'     => '00000000-0000-0000-0000-000000000000',
    'AZURE_CLIENT_SECRET' => 'COLE-AQUI-O-VALOR-DO-SECRET',

    // Caixa que envia (e responde ao visitante) e caixa que recebe a cópia.
    'GRAPH_SENDER' => 'comercial@intelium.ai',
    'CONTACT_TO'   => 'comercial@intelium.ai',
];
