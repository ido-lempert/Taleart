import { DOCUMENT } from '@angular/common';
import { inject, Injectable } from '@angular/core';

/** What a write tool asks the person to approve: a heading and one line per change. */
export interface ConfirmRequest {
  title: string;
  changes: readonly string[];
  allowLabel?: string;
}

let nextId = 0;

/**
 * The in-page dialog a write tool of an AI agent (WebMCP) waits on: exactly what will change, then Allow or Cancel.
 * A modal `<dialog>`: the browser keeps the focus inside and Escape cancels. The focus starts on Cancel, so a stray
 * Enter does not approve, and returns to where it was. The text is set as text, never as markup.
 */
@Injectable({ providedIn: 'root' })
export class WebMcpConfirm {
  private readonly doc = inject(DOCUMENT);
  /** Requests are shown one after another. */
  private queue: Promise<unknown> = Promise.resolve();

  /** Resolves true only when the person pressed Allow. */
  ask(request: ConfirmRequest): Promise<boolean> {
    const result = this.queue.then(() => this.show(request));
    this.queue = result.catch(() => undefined);
    return result;
  }

  private show(request: ConfirmRequest): Promise<boolean> {
    const doc = this.doc;
    const id = `web-mcp-confirm-${nextId++}`;
    const opener = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;

    const dialog = doc.createElement('dialog');
    dialog.className = 'web-mcp-confirm';
    dialog.setAttribute('aria-labelledby', `${id}-title`);
    dialog.setAttribute('aria-describedby', `${id}-changes`);

    const body = doc.createElement('div');
    const title = doc.createElement('h2');
    title.id = `${id}-title`;
    title.className = 'web-mcp-confirm__title';
    title.textContent = request.title;
    const list = doc.createElement('ul');
    list.id = `${id}-changes`;
    list.className = 'web-mcp-confirm__changes';
    for (const change of request.changes) {
      const item = doc.createElement('li');
      item.textContent = change;
      list.append(item);
    }
    const actions = doc.createElement('div');
    actions.className = 'web-mcp-confirm__actions';
    const cancel = doc.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn btn--secondary';
    cancel.textContent = 'Cancel';
    cancel.autofocus = true;
    const allow = doc.createElement('button');
    allow.type = 'button';
    allow.className = 'btn btn--primary';
    allow.textContent = request.allowLabel ?? 'Allow';
    actions.append(cancel, allow);
    body.append(title, list, actions);
    dialog.append(body);

    return new Promise<boolean>((resolve) => {
      let done = false;
      // One end for every way out: the buttons, Escape (the dialog's own close event) and the backdrop.
      const finish = (allowed: boolean) => {
        if (done) return;
        done = true;
        if (typeof dialog.close === 'function') dialog.close();
        else dialog.removeAttribute('open');
        dialog.remove();
        opener?.focus?.();
        resolve(allowed);
      };
      // Only Allow answers true; Cancel, Escape and the backdrop answer false.
      allow.addEventListener('click', () => finish(true));
      cancel.addEventListener('click', () => finish(false));
      dialog.addEventListener('click', (event) => {
        // Only a click on the backdrop (outside the dialog's box) answers no, not one on its padding.
        const box = dialog.getBoundingClientRect();
        const outside = event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
        if (event.target === dialog && outside) finish(false);
      });
      dialog.addEventListener('close', () => finish(false));
      doc.body.append(dialog);
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
      cancel.focus();
    });
  }
}
