# AuctaFlux no WhatsApp da organização

A integração atual conecta uma instância já ativa na Flux a uma organização.
A caixa de entrada envia e recebe texto, espelha mensagens de texto enviadas
pelo celular e recebe status de envio, entrega, leitura e falha. A Flux aplica a
janela de atendimento do WhatsApp. Os Follow-ups podem usar um modelo Utility
aprovado quando a janela estiver fechada. Anexos e importação de histórico
continuam fora do escopo da integração.

## Configuração

1. Confirme o número e o ID da instância pelo painel ou pela API da Flux.
2. Com uma sessão de administrador da organização selecionada, envie
   `POST /api/v1/channels/partner/auctaflux` com `workspace_id`, `api_key`,
   `forward_secret`, `display_name` e `expected_phone` (só dígitos). Use
   os segredos da instância aprovada. O servidor confere o número na Flux e
   cifra a credencial e o segredo antes de gravar.
3. Preencha o encaminhamento (`forward_to_url`) somente na instância
   cadastrada, com o `webhook_url` retornado. Trate a URL como dado privado.
4. Envie uma mensagem de um contato de teste para o número conectado. Confira
   a conversa no inbox da organização e responda por ela dentro da janela de
   atendimento. Confira o recebimento no celular e o aviso de entrega no CRM.
5. Na coexistência, envie uma mensagem pelo WhatsApp Business do número
   conectado e confirme se ela aparece no CRM como envio do celular.

O canal pode ficar visível antes de a Flux apontar para o webhook. Se um aviso
de entrega chegar antes do CRM salvar o ID do WhatsApp, a rota retorna 503
para a Flux tentar de novo. A Central de Conexões mostra o estado do canal e
a exclusão invalida a URL cadastrada no CRM. Remova o encaminhamento na Flux
ao desativar a integração.

Mantenha cada instância Flux dedicada ao número que foi cadastrado. Para
trocar o número, encerre o encaminhamento anterior e use uma nova instância.
Assim recibos e mensagens atrasados da instância anterior continuam separados.

## Lembrete com economia de templates

Em **Agente de IA → Follow-ups**, adicione uma ação de texto e escolha
**Sincronizar modelos aprovados**. Selecione o Utility daquela conexão e
preencha os campos indicados pelo texto do modelo. Use a sincronização de novo
depois que a Meta aprovar ou alterar um modelo. O número vem do modelo
selecionado, inclusive se o workspace tiver outras conexões.

O fluxo escolhe texto livre quando o contato tem janela aberta. Fora da janela,
o worker confere na Flux se o modelo ainda está aprovado como Utility antes
do envio. Sem modelo elegível, o passo é interrompido. A confirmação de entrega
continua chegando ao Inbox pela integração existente.

## Reverter a versão do aplicativo

Antes de voltar para uma imagem anterior ao suporte à Flux, remova a URL de
encaminhamento na Flux e arquive o canal Flux no CRM. Assim o monitoramento da
imagem anterior consulta somente os provedores que reconhece. Preserve o
schema atualizado para manter o histórico da integração e dos webhooks.
Na imagem anterior, use as conversas Flux somente para consulta até voltar
para uma imagem compatível.
