// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { OwnerWorkbench } from '../../src/ui/pages/focus/OwnerWorkbench.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' },
  }),
}));

const items = [
  {
    key: 'item-1',
    kind: 'approval' as const,
    title: 'First item',
    summary: 'Summary one',
    content: createElement('div', null, createElement('input', { 'aria-label': 'note-field' })),
  },
  {
    key: 'item-2',
    kind: 'approval' as const,
    title: 'Second item',
    summary: 'Summary two',
    content: createElement('div', null, 'Body two'),
  },
];

function renderWorkbench(initialEntry = '/workbench?review=item-1') {
  return render(
    createElement(
      MemoryRouter,
      { initialEntries: [initialEntry] },
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: '/workbench',
          element: createElement(OwnerWorkbench, { items, uncertain: false, completed: null }),
        }),
      ),
    ),
  );
}

afterEach(cleanup);

describe('OwnerWorkbench keyboard navigation (UX-07)', () => {
  it('returns to the queue list on Escape when an item is open, but ignores Escape inside inputs', async () => {
    renderWorkbench('/workbench?review=item-1');
    const input = screen.getByLabelText('note-field');
    expect(screen.getByTestId('owner-work-reading').textContent).toContain('First item');

    // Escape inside an input should not clear selection
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Escape', bubbles: true });
    });
    expect(screen.getByTestId('owner-work-reading').textContent).toContain('First item');

    // Escape outside form fields clears selection back to list
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(screen.queryByLabelText('note-field')).toBeNull();
    expect(screen.getByTestId('owner-work-reading').textContent).toContain('pages.focus.workbench.startTitle');
  });

  it('moves to the next item on J', async () => {
    renderWorkbench('/workbench?review=item-1');
    await act(async () => {
      fireEvent.keyDown(window, { key: 'j' });
    });
    expect(screen.getByTestId('owner-work-reading').textContent).toContain('Second item');
  });
});
