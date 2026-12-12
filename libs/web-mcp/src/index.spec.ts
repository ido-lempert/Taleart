import { registerWebMcpTools, toolError, toolResult, type ModelContext, type WebMcpTool } from './index';

const tool = (name: string, execute: WebMcpTool['execute'] = () => toolResult({ ok: true })): WebMcpTool => ({
  name,
  description: name,
  inputSchema: { type: 'object', properties: {} },
  execute,
});

function fake(): { registered: WebMcpTool[]; unregistered: string[]; context: ModelContext } {
  const registered: WebMcpTool[] = [];
  const unregistered: string[] = [];
  return {
    registered,
    unregistered,
    context: {
      registerTool: (t) => void registered.push(t),
      unregisterTool: (name) => void unregistered.push(name),
    },
  };
}

describe('registerWebMcpTools', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('does nothing without navigator.modelContext', () => {
    vi.stubGlobal('navigator', {});
    expect(() => registerWebMcpTools([tool('a')])()).not.toThrow();
  });

  it('does nothing without a navigator', () => {
    vi.stubGlobal('navigator', undefined);
    expect(() => registerWebMcpTools([tool('a')])()).not.toThrow();
  });

  it('registers every tool and unregisters them once', () => {
    const { registered, unregistered, context } = fake();
    vi.stubGlobal('navigator', { modelContext: context });
    const off = registerWebMcpTools([tool('a'), tool('b')]);
    expect(registered.map((t) => t.name)).toEqual(['a', 'b']);
    off();
    off();
    expect(unregistered).toEqual(['a', 'b']);
  });

  it('skips a tool the browser refuses', () => {
    const { registered } = fake();
    const context: ModelContext = {
      registerTool: (t) => {
        if (t.name === 'bad') throw new Error('duplicate');
        registered.push(t);
      },
    };
    vi.stubGlobal('navigator', { modelContext: context });
    registerWebMcpTools([tool('bad'), tool('good')])();
    expect(registered.map((t) => t.name)).toEqual(['good']);
  });

  it('turns a thrown error into an error result', async () => {
    const { registered, context } = fake();
    vi.stubGlobal('navigator', { modelContext: context });
    registerWebMcpTools([
      tool('x', () => {
        throw new Error('boom');
      }),
    ]);
    const agent = { requestUserInteraction: <T>(step: () => T | Promise<T>) => Promise.resolve(step()) };
    expect(await registered[0].execute({}, agent)).toEqual(toolError('boom'));
  });
});
