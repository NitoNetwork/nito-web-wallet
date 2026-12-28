import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { detectBrowserLanguage, WALLET_LANGUAGES } from './i18n';
import {
  TRANSLATED_SEND_ERROR_CODES,
  translateNetworkError,
  translateWalletError,
} from './i18nError';
import { MESSAGES, translateCatalogMessage } from './i18nMessages';

const placeholders = (message: string) =>
  [...message.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}/gu)]
    .map((match) => match[1])
    .sort();

const walletTsxFiles = () => {
  const visit = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) return visit(path);
      return entry.isFile() && entry.name.endsWith('.tsx') ? [path] : [];
    });

  return ['app', 'components']
    .flatMap((directory) => visit(resolve(process.cwd(), directory)))
    .map((path) => relative(process.cwd(), path).replaceAll('\\', '/'))
    .sort();
};

describe('wallet languages', () => {
  it('offers the nine supported interface languages', () => {
    expect(WALLET_LANGUAGES.map(({ code }) => code)).toEqual([
      'en',
      'zh',
      'de',
      'es',
      'fr',
      'ja',
      'tr',
      'pt',
      'ru',
    ]);
  });

  it('selects the first supported browser language and falls back to English', () => {
    expect(detectBrowserLanguage(['fr-FR', 'en-US'])).toBe('fr');
    expect(detectBrowserLanguage(['nl-NL', 'pt-BR'])).toBe('pt');
    expect(detectBrowserLanguage(['nl-NL'])).toBe('en');
  });

  it('keeps every locale synchronously available for instant switching', () => {
    expect(WALLET_LANGUAGES.every(({ code }) => Boolean(MESSAGES[code]))).toBe(
      true,
    );
  });

  it('keeps wallet synchronization independent from translation changes', () => {
    const provider = readFileSync(
      resolve(process.cwd(), 'src/i18n.tsx'),
      'utf8',
    );
    const dashboard = readFileSync(
      resolve(process.cwd(), 'app/wallet-dashboard.tsx'),
      'utf8',
    );
    expect(provider).toContain(
      'translateCatalogMessage(language, key, variables)',
    );
    expect(dashboard).toContain('const translatorRef = useRef(t);');
    expect(dashboard).toContain('}, [cache, chain, deriveAddresses, orchard, summary]);');
    expect(dashboard).not.toContain('}, [cache, chain, deriveAddresses, orchard, summary, t]);');
  });

  it('contains the same complete key and placeholder set in every language', () => {
    const languages = WALLET_LANGUAGES.map(({ code }) => code);
    const referenceKeys = Object.keys(MESSAGES.en).sort();

    for (const language of languages) {
      expect(Object.keys(MESSAGES[language]).sort()).toEqual(referenceKeys);
      for (const key of referenceKeys) {
        const translation = MESSAGES[language][key as keyof typeof MESSAGES.en];
        expect(translation.trim(), `${language}:${key}`).not.toBe('');
        expect(placeholders(translation), `${language}:${key}`).toEqual(
          placeholders(MESSAGES.en[key as keyof typeof MESSAGES.en]),
        );
      }
    }
  });

  it('localizes the testnet faucet link and its help in every language', () => {
    for (const { code } of WALLET_LANGUAGES) {
      if (code === 'en') continue;
      for (const key of ['home.faucet', 'home.faucetInfoLabel', 'home.faucetInfo'] as const) {
        expect(MESSAGES[code][key], `${code}:${key}`).not.toBe(MESSAGES.en[key]);
      }
    }
  });

  it('localizes every send code and never exposes an unknown raw error', () => {
    for (const { code: language } of WALLET_LANGUAGES) {
      const t = (key: keyof typeof MESSAGES.en) =>
        translateCatalogMessage(language, key);
      for (const code of TRANSLATED_SEND_ERROR_CODES) {
        const localized = translateWalletError({ code }, t);
        expect(localized.length, `${language}:${code}`).toBeGreaterThan(0);
        expect(localized).not.toContain(code);
      }
      const sentinel = 'RAW_SERVER_ERROR_MUST_NOT_LEAK';
      expect(translateWalletError(new Error(sentinel), t)).not.toContain(
        sentinel,
      );
      expect(translateNetworkError('NETWORK_SYNC_FAILED', t)).not.toContain(
        'NETWORK_SYNC_FAILED',
      );
    }
  });

  it('keeps visible JSX and accessibility labels behind the translation layer', () => {
    const files = walletTsxFiles();
    const allowedBrandText = new Set(['NITO', 'Nito', 'Web Wallet']);

    for (const file of files) {
      const source = readFileSync(resolve(process.cwd(), file), 'utf8');
      const sourceFile = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      );
      const rawVisibleText: string[] = [];
      const rawAccessibilityLabels: string[] = [];
      const visit = (node: ts.Node) => {
        if (ts.isJsxText(node)) {
          const text = node.getText(sourceFile).replace(/\s+/gu, ' ').trim();
          if (text && !allowedBrandText.has(text)) rawVisibleText.push(text);
        }
        if (
          ts.isJsxAttribute(node) &&
          ['alt', 'aria-label', 'placeholder', 'title'].includes(
            node.name.getText(sourceFile),
          ) &&
          node.initializer &&
          ts.isStringLiteral(node.initializer)
        ) {
          const text = node.initializer.text.trim();
          if (text && !allowedBrandText.has(text))
            rawAccessibilityLabels.push(text);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);

      expect(rawVisibleText, file).toEqual([]);
      expect(rawAccessibilityLabels, file).toEqual([]);
      expect(source, file).not.toMatch(/(?:caught|error)\.message/u);
      expect(source, file).not.toContain('errorMessage');
    }
  });

  it('routes every form through wallet-language constraint validation', () => {
    const rawForms: string[] = [];
    for (const file of walletTsxFiles()) {
      if (file === 'components/localized-form.tsx') continue;
      const source = readFileSync(resolve(process.cwd(), file), 'utf8');
      const sourceFile = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      );
      const visit = (node: ts.Node) => {
        if (
          (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          node.tagName.getText(sourceFile) === 'form'
        ) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(
            node.getStart(sourceFile),
          );
          rawForms.push(`${file}:${line + 1}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
      expect(source, file).not.toContain('.validationMessage');
      expect(source, file).not.toContain('.reportValidity(');
    }

    expect(rawForms).toEqual([]);
    const localizedForm = readFileSync(
      resolve(process.cwd(), 'components/localized-form.tsx'),
      'utf8',
    );
    expect(localizedForm).toContain(
      'onInvalidCapture={localizeInvalidMessage}',
    );
    expect(localizedForm).toContain('onInputCapture={clearLocalizedMessage}');
    expect(localizedForm).toContain('form.querySelectorAll(');
    expect(localizedForm).toContain("'input, select, textarea'");
  });

  it('exposes the translated official repository as a secure external link', () => {
    const source = readFileSync(resolve(process.cwd(), 'app/page.tsx'), 'utf8');

    expect(source).toContain("t('footer.officialRepository')");
    expect(source).toContain(
      'href="https://github.com/NitoNetwork/nito-web-wallet"',
    );
    expect(source).toContain('target="_blank"');
    expect(source).toContain('rel="noopener noreferrer"');
    expect(source).toContain('packageManifest.version');
    expect(source).toContain(
      '`https://github.com/NitoNetwork/nito-web-wallet/releases/tag/v${WALLET_VERSION}`',
    );
    expect(source).toContain(
      'const WALLET_VERSION_LABEL = `v${WALLET_VERSION}`;',
    );
    expect(source).toContain('{WALLET_VERSION_LABEL}');
  });

  it('translates disabled session locking in every language', () => {
    for (const catalog of Object.values(MESSAGES)) {
      expect(catalog['settings.never']).toBeTruthy();
    }
  });

  it('keeps the required English BIP39 passphrase warnings exact and translates every new key', () => {
    expect(MESSAGES.en['access.bip39PassphraseTitle']).toBe(
      'Optional BIP39 passphrase',
    );
    expect(MESSAGES.en['access.bip39PassphraseCreateWarning']).toBe(
      'This passphrase is an additional secret associated with your recovery phrase.\nEnter it exactly: a different value opens a different wallet.',
    );
    expect(MESSAGES.en['access.bip39PassphraseImportWarning']).toBe(
      'This passphrase is an additional secret associated with your recovery phrase.\nEnter it exactly: a different value opens a different wallet.',
    );
    expect(MESSAGES.fr['access.bip39PassphraseImportWarning']).toBe(
      'Cette passphrase est un secret supplémentaire associé à votre phrase de récupération.\nSaisissez-la exactement : une valeur différente ouvre un wallet différent.',
    );
    for (const { code } of WALLET_LANGUAGES) {
      expect(MESSAGES[code]['access.bip39PassphraseCreateWarning']).toBe(
        MESSAGES[code]['access.bip39PassphraseImportWarning'],
      );
    }
    const keys = [
      'access.bip39PassphraseTitle',
      'access.bip39PassphraseCreateWarning',
      'access.bip39PassphraseImportWarning',
      'access.bip39PassphraseLabel',
      'access.bip39PassphraseConfirmLabel',
      'access.bip39PassphrasePlaceholder',
      'access.bip39PassphraseConfirmPlaceholder',
      'backup.bip39PassphraseSaved',
      'errors.bip39PassphraseMismatch',
    ] as const;
    for (const key of keys) {
      for (const { code } of WALLET_LANGUAGES) {
        expect(MESSAGES[code][key].trim(), `${code}:${key}`).not.toBe('');
        if (code !== 'en') {
          expect(MESSAGES[code][key], `${code}:${key}`).not.toBe(
            MESSAGES.en[key],
          );
        }
      }
    }
  });

  it('keeps translated source tabs inside narrow mobile grid columns', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'app/wallet-access-workspace.tsx'),
      'utf8',
    );

    expect(source).toContain('group/source flex min-h-16 min-w-0');
    expect(source).toContain('<span className="min-w-0 break-words">');
  });

  it('keeps information tooltips inside the visible viewport', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'components/info-tip.tsx'),
      'utf8',
    );

    expect(source).toContain('createPortal(');
    expect(source).toContain('document.body');
    expect(source).toContain('positionInfoTip(');
    expect(source).not.toContain('onPointerEnter');
  });

  it('gives every icon-only narrow-screen tab an accessible name', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'app/wallet-dashboard.tsx'),
      'utf8',
    );

    expect(source).toContain('aria-label={label}');
  });

  it('does not keep orphaned translations outside the locale files', () => {
    const sourceFiles = [
      ...walletTsxFiles(),
      'src/i18nError.ts',
      'src/ui/walletHomeSummary.ts',
    ];
    const source = sourceFiles
      .map((file) => readFileSync(resolve(process.cwd(), file), 'utf8'))
      .join('\n');
    const orphaned = Object.keys(MESSAGES.en).filter(
      (key) => !source.includes(`'${key}'`) && !source.includes(`"${key}"`),
    );

    expect(orphaned).toEqual([]);
  });
});
