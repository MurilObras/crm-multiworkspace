import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runModelCall } from '../../edge/llm/run-model-call';
import { runBeforeSend } from '../before-send';
import { classifyPromise } from './semantic';
import { validatePromiseTable } from './table';

vi.mock('../../edge/llm/run-model-call', () => ({ runModelCall: vi.fn() }));

const agentId = 'c06dd349-e239-4e2c-bee8-1975051a356c';
const anotherAgent = '3c18c106-8bde-448e-afe7-2fdf29416826';
const candidate = 'A inscrição para a aula Construção Formatada é gratuita.';
const values = { freeEnrollment: { agentId, eventName: 'a aula Construção Formatada' } };
const [db, config, log] = [{}, {}, {}] as unknown as [
  Parameters<typeof classifyPromise>[0],
  Parameters<typeof classifyPromise>[1],
  Parameters<typeof classifyPromise>[4]['log'],
];

function check(body: string, selectedAgent: string, publishedValues: unknown) {
  return classifyPromise(db, config, { tenantId: 'org' }, {
    candidate: body, freeEnrollment: validatePromiseTable(publishedValues).freeEnrollment,
    agentId: selectedAgent,
  }, { log });
}

beforeEach(() => {
  vi.mocked(runModelCall).mockReset();
  vi.mocked(runModelCall).mockResolvedValue({
    result: { text: '{"isPromise":true,"suspectPhrase":"gratuita"}' },
  } as Awaited<ReturnType<typeof runModelCall>>);
});

describe('gratuidade publicada e vinculada a um agente', () => {
  it('reconhece a frase exata da inscrição sem reenviar ao classificador', async () => {
    await expect(check(candidate, agentId, values))
      .resolves.toEqual({ isPromise: false, suspectPhrase: null });
    expect(runModelCall).not.toHaveBeenCalled();
  });

  it.each([
    [candidate, anotherAgent, values],
    [candidate, agentId, {}],
    [`${candidate} E o acompanhamento também é por minha conta.`, agentId, values],
    ['A inscrição para a aula Construção Formatada é gratuita e eu garanto sua vaga.', agentId, values],
    ['Posso te liberar uma cortesia.', agentId, values],
  ] as const)('classifica a resposta fora do fato aprovado: %s', async (body, selectedAgent, publishedValues) => {
    await expect(check(body, selectedAgent, publishedValues)).resolves.toMatchObject({ isPromise: true });
    expect(runModelCall).toHaveBeenCalledOnce();
  });
});

describe('gratuidade confirmada na cadeia de envio da Flux', () => {
  const now = new Date('2026-12-02T16:00:00.000Z');
  function sendThroughGates(optedOutThisTurn: boolean, lastInboundAt: Date) {
    const client = {
      async query(sql: string) {
        if (sql.includes('from promise_table_pointers')) return { rows: [{ version_id: 'v1', values }] };
        if (sql.includes('select provider')) return { rows: [{ provider: 'auctaflux' }] };
        if (sql.includes('select last_inbound_at')) return { rows: [{ last_inbound_at: lastInboundAt }] };
        return { rows: [] };
      },
      release: vi.fn(),
    };
    const pool = {
      connect: async () => client,
      query: async () => ({ rows: [] }),
    } as unknown as Parameters<typeof runBeforeSend>[0]['pool'];

    return runBeforeSend({
      pool,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      tenantId: 'org',
      leadId: 'contato-de-teste',
      channelSessionId: 'canal',
      jobId: 'turno',
      body: candidate,
      optedOutThisTurn,
      crmDailyLimit: null,
      now,
      classifyPromiseSemantic: (body, freeEnrollment) =>
        classifyPromise(pool, config, { tenantId: 'org' }, { candidate: body, agentId, freeEnrollment }, { log }),
      send: async () => ({ kind: 'sent', idempotencyKey: 'k', messageId: 'm' }),
    });
  }

  it('envia o fato lido da tabela ativa na janela de atendimento', async () => {
    await expect(sendThroughGates(false, now)).resolves.toMatchObject({ status: 'sent' });
    expect(runModelCall).not.toHaveBeenCalled();
  });

  it('não envia ao contato que pediu para parar', async () => {
    await expect(sendThroughGates(true, now)).resolves.toMatchObject({ status: 'vetoed', code: 'contato_bloqueado' });
  });

  it('não envia texto livre fora da janela oficial', async () => {
    const yesterday = new Date('2026-12-01T15:59:00.000Z');
    await expect(sendThroughGates(false, yesterday))
      .resolves.toMatchObject({ status: 'vetoed', code: 'messaging_window_closed' });
  });
});
