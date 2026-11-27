/**
 * Standalone smoke test for the HTTP adapter — imports ONLY @papercusp/tooldef
 * + this package (no agent-mcp, no host policies). Proves the adapter routes +
 * dispatches with an empty DI surface. The Papercusp-integration coverage
 * (superuser admission, bearer auth, quota 429) lives in
 * @papercusp/agent-mcp's http-projection.test.ts, which supplies the host policies.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  registerProjectedTool,
  _resetProjectionRegistryForTests,
  type ProjectedTool,
  type UnifiedToolContext,
} from '@papercusp/tooldef';
import {
  handleHttpToolRequest,
  handleHttpToolRequestStreaming,
  type HttpToolRequest,
  type HttpToolHostExtras,
  type ToolScope,
} from './http-projection';

const makeTool = (over: Partial<ProjectedTool> = {}): ProjectedTool => ({
  pluginName: 'fixture',
  description: 'fixture tool',
  inputSchema: { type: 'object' },
  capabilities: [],
  expose: { mcp: { name: 'fix.tool' }, http: { path: '/api/plugins/fixture/tool' } },
  fn: async (input) => ({ content: [{ type: 'text', text: `echo:${JSON.stringify(input)}` }] }),
  ...over,
});

const REQ = (over: Partial<HttpToolRequest> = {}): HttpToolRequest => ({
  method: 'POST',
  pathname: '/api/plugins/fixture/tool',
  searchParams: new URLSearchParams(),
  headers: {},
  body: { x: 1 },
  ...over,
});

const EXTRAS = (over: Partial<HttpToolHostExtras> = {}): HttpToolHostExtras => ({ deps: {}, ...over });

function recordingSink() {
  return { event: vi.fn(), eventRaw: vi.fn(), close: vi.fn(), comment: vi.fn(),
    heartbeat: vi.fn(), done: vi.fn(), onClose: vi.fn(), closed: false };
}

afterEach(() => _resetProjectionRegistryForTests());

describe('handleHttpToolRequest (standalone — no host policies)', () => {
  it('preserves a handler error flag and the original blocks in JSON', async () => {
    const content = [{ type: 'text' as const, text: 'raw diagnostic' }];
    registerProjectedTool(makeTool({ fn: async () => ({ content, isError: true }) }));
    const response = await handleHttpToolRequest(REQ(), EXTRAS());
    expect(response).toMatchObject({ status: 200, body: { content, isError: true } });
  });

  it.each([true, false])('derives streaming guidance from the terminal content (visible=%s)', async visible => {
    const payload = { ok: false, errorCode: 'invoice_missing', message: 'Invoice 82 is missing its ledger entry' };
    const content = [{ type: 'text' as const, text: visible ? JSON.stringify(payload) : '1 failure' }];
    const metadata = { entries: [{ id: 'EI-82' }] };
    registerProjectedTool(makeTool({ fn: async () => ({ content, structuredContent: payload, isError: true }) }));
    const sink = recordingSink();
    const observed = vi.fn();
    const finalizeResponse: NonNullable<HttpToolHostExtras['deps']['finalizeResponse']> = async ({ result }) => {
      observed(result.result);
      const first = result.result?.content[0];
      return first?.type === 'text' && first.text === JSON.stringify(payload) ? { visibleNotice: 'Already tracked', metadata } : null;
    };
    await handleHttpToolRequestStreaming(REQ(), EXTRAS({ deps: { finalizeResponse } }), sink);
    expect(observed).toHaveBeenCalledExactlyOnceWith({ content });
    expect(sink.event).toHaveBeenCalledWith('done', visible
      ? [...content, { type: 'text', text: 'Already tracked', _meta: { knownIssueContext: metadata } }] : content);
    expect(sink.close).toHaveBeenCalledOnce();
  });

  it('preserves raw string errors without looking up a hidden diagnostic code', async () => {
    registerProjectedTool(makeTool({ eventWireKinds: { error: 'string' }, fn: async () => { throw new Error('invoice posting failed'); } }));
    const sink = recordingSink();
    const finalizeResponse = vi.fn();
    await handleHttpToolRequestStreaming(REQ(), EXTRAS({ deps: { finalizeResponse } }), sink);
    expect(sink.eventRaw).toHaveBeenCalledWith('error', 'invoice posting failed');
    expect(sink.event).not.toHaveBeenCalled();
    expect(finalizeResponse).not.toHaveBeenCalled();
  });

  it('threads execution metadata outside unchanged business arguments and preserves host deadlines', async () => {
    const seen = vi.fn();
    const deadline = Date.now() + 15000;
    registerProjectedTool(makeTool({ fn: async (input, ctx) => {
      seen(input, ctx.toolExecution, ctx.executionDeadlineAtMs, ctx.transportResponseDeadlineAtMs);
      return { content: [{ type: 'text', text: 'ok' }] };
    } }));
    const result = await handleHttpToolRequest(REQ({ headers: {
      'x-papercusp-execution': JSON.stringify({ mode: 'sync', responseWindowMs: 1000 }),
    }, executionDeadlineAtMs: deadline, transportResponseDeadlineAtMs: null }), EXTRAS());
    expect(result.status).toBe(200);
    expect(seen).toHaveBeenCalledWith({ x: 1 }, { mode: 'sync', responseWindowMs: 1000 }, deadline, null);
  });
  it.each([
    { mode: 'async' }, { mode: 'bogus' }, { mode: 'sync', responseWindowMs: 0 },
    { mode: 'sync', responseWindowMs: 60001 }, { executionDeadlineAtMs: Date.now() + 999999 },
  ])('refuses invalid or unsupported execution metadata before admission: %j', async request => {
    const handler = vi.fn(async () => ({ content: [] }));
    registerProjectedTool(makeTool({ fn: handler }));
    const result = await handleHttpToolRequest(REQ({ headers: {
      'x-papercusp-execution': JSON.stringify(request),
    } }), EXTRAS());
    expect(result.status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
  });
  it('passes only a host-owned idempotency key into the tool context', async () => {
    const keys: unknown[] = [];
    registerProjectedTool(makeTool({ fn: async (_input, ctx) => {
      keys.push(ctx.idempotencyKey);
      return { content: [{ type: 'text', text: 'ok' }] };
    } }));
    await handleHttpToolRequest(REQ({ idempotencyKey: 'phone-write', headers: { 'idempotency-key': 'untrusted' } }), EXTRAS());
    await handleHttpToolRequest(REQ({ headers: { 'idempotency-key': 'untrusted' } }), EXTRAS());
    expect(keys).toEqual(['phone-write', undefined]);
  });
  it('dispatches a tool and returns 200 + content', async () => {
    registerProjectedTool(makeTool());
    const res = await handleHttpToolRequest(REQ(), EXTRAS());
    expect(res.status).toBe(200);
    expect((res.body as { content: Array<{ text: string }> }).content[0].text).toContain('echo:');
  });

  it('returns 404 for an unknown path', async () => {
    const res = await handleHttpToolRequest(REQ({ pathname: '/api/nope' }), EXTRAS());
    expect(res.status).toBe(404);
  });

  it('returns 405 for a disallowed method', async () => {
    registerProjectedTool(makeTool());
    const res = await handleHttpToolRequest(REQ({ method: 'DELETE' }), EXTRAS());
    expect(res.status).toBe(405);
  });
});

describe('runScoped scoping seam (P-062 Phase 3)', () => {
  // A tool that records the ctx.tx it was dispatched with, so we can assert
  // which DB handle the seam routed to the handler.
  const txRecorderTool = (sink: { tx?: unknown }): ProjectedTool =>
    makeTool({
      needsWorkspaceTx: true,
      fn: async (_input, ctx) => {
        sink.tx = (ctx as { tx?: unknown }).tx;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

  it('runs dispatch inside runScoped, and the tx it yields becomes ctx.tx', async () => {
    const SENTINEL = { marker: 'scoped-tx' } as unknown;
    const sink: { tx?: unknown } = {};
    registerProjectedTool(txRecorderTool(sink));
    let scopedCalled = false;
    const res = await handleHttpToolRequest(
      REQ(),
      EXTRAS({
        runScoped: async (_scope, run) => {
          scopedCalled = true;
          return run(SENTINEL as UnifiedToolContext['tx']);
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(scopedCalled).toBe(true);
    expect(sink.tx).toBe(SENTINEL);
  });

  it('falls back to the static resolvePrincipalAndTx tx when runScoped is absent', async () => {
    const STATIC = { marker: 'static-tx' } as unknown;
    const sink: { tx?: unknown } = {};
    registerProjectedTool(txRecorderTool(sink));
    const res = await handleHttpToolRequest(
      REQ({ headers: { authorization: 'Bearer x' } }),
      EXTRAS({
        resolvePrincipalAndTx: async () => ({
          principal: { slug: 's', workspaceId: 'w', capabilities: new Set<string>() },
          tx: STATIC as UnifiedToolContext['tx'],
        }),
      }),
    );
    expect(res.status).toBe(200);
    expect(sink.tx).toBe(STATIC);
  });

  it('passes the resolved scope (tool, workspaceId, isSuperuser) to runScoped', async () => {
    let scope: ToolScope | undefined;
    registerProjectedTool(makeTool());
    await handleHttpToolRequest(
      REQ({ searchParams: new URLSearchParams('workspace=ws-42') }),
      EXTRAS({
        runScoped: async (s, run) => { scope = s; return run(undefined); },
      }),
    );
    expect(scope?.workspaceId).toBe('ws-42');
    expect(scope?.tool.expose.mcp?.name).toBe('fix.tool');
    expect(scope?.isSuperuser).toBe(false);
  });
});
