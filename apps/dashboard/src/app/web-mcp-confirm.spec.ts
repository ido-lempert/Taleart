import { TestBed } from '@angular/core/testing';
import { WebMcpConfirm } from './web-mcp-confirm';

describe('WebMcpConfirm', () => {
  const request = { title: 'Allow it?', changes: ['Create <b>x</b>'] };
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const dialog = (): HTMLDialogElement => {
    const found = document.querySelector<HTMLDialogElement>('dialog.web-mcp-confirm');
    if (!found) throw new Error('no dialog');
    return found;
  };
  const gone = () => document.querySelector('dialog.web-mcp-confirm') === null;

  afterEach(() => document.querySelectorAll('dialog.web-mcp-confirm').forEach((d) => d.remove()));

  it('shows the changes as text and resolves true on Allow', async () => {
    const answer = TestBed.inject(WebMcpConfirm).ask(request);
    await flush();
    expect(dialog().textContent).toContain('Create <b>x</b>');
    expect(dialog().querySelector('b')).toBeNull();
    const buttons = [...dialog().querySelectorAll('button')];
    expect(document.activeElement).toBe(buttons[0]);
    expect(buttons[0].textContent).toBe('Cancel');
    buttons[1].click();
    expect(await answer).toBe(true);
    expect(gone()).toBe(true);
  });

  it('resolves false on Cancel and on Escape', async () => {
    const confirm = TestBed.inject(WebMcpConfirm);
    const first = confirm.ask(request);
    await flush();
    dialog().querySelectorAll('button')[0].click();
    expect(await first).toBe(false);
    const second = confirm.ask(request);
    await flush();
    dialog().dispatchEvent(new Event('close'));
    expect(await second).toBe(false);
  });

  it('shows one request after another', async () => {
    const confirm = TestBed.inject(WebMcpConfirm);
    const first = confirm.ask(request);
    const second = confirm.ask({ ...request, title: 'Second?' });
    await flush();
    expect(document.querySelectorAll('dialog.web-mcp-confirm')).toHaveLength(1);
    dialog().querySelectorAll('button')[1].click();
    await first;
    await flush();
    expect(dialog().textContent).toContain('Second?');
    dialog().dispatchEvent(new Event('close'));
    expect(await second).toBe(false);
  });
});
