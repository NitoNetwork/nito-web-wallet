import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { OrchardThreadSettings } from '@/components/orchard-thread-settings';
import { useOrchardThreadSettings } from '../crypto/orchardThreadSettings';
import { LanguageProvider } from '../i18n';

vi.mock('../crypto/orchardThreadSettings', () => ({
  useOrchardThreadSettings: vi.fn(),
}));

function render(
  overrides: Partial<ReturnType<typeof useOrchardThreadSettings>> = {},
) {
  vi.mocked(useOrchardThreadSettings).mockReturnValue({
    limit: 0,
    setLimit: vi.fn(),
    maximum: 4,
    automatic: 2,
    effective: undefined,
    busy: false,
    ...overrides,
  });
  return renderToStaticMarkup(
    createElement(LanguageProvider, null, createElement(OrchardThreadSettings)),
  );
}

describe('Orchard thread settings', () => {
  it('distinguishes the automatic limit from all available manual choices', () => {
    const html = render();
    expect(html).toContain('for="orchard-proof-threads"');
    expect(html).toContain('value="0" selected="">Automatic (2)');
    expect(html).toContain('value="4">4');
    expect(html.match(/<option /g)).toHaveLength(5);
    expect(html).not.toMatch(/<select[^>]* disabled=/);
  });

  it('preserves the requested limit and reports a lower actual thread count', () => {
    const manual = render({ limit: 4, effective: 2 });
    expect(manual).toContain('value="4" selected="">4');
    expect(manual).toContain('reduced the thread count to 2');
    expect(render({ effective: 1 })).toContain('reduced the thread count to 1');
    expect(render({ effective: 2 })).not.toContain('reduced the thread count');
  });

  it('disables the selector during work or when threads are unavailable', () => {
    expect(render({ busy: true })).toMatch(/<select[^>]* disabled=/);
    const single = render({ maximum: 1, automatic: 1 });
    expect(single).toMatch(/<select[^>]* disabled=/);
    expect(single).toContain('Only one thread');
  });
});
