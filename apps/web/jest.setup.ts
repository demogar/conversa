import packageJson from './package.json';
import '@testing-library/jest-dom';

// next.config.ts inlines these into the build; tests read the same values.
process.env.CONVERSA_VERSION = packageJson.version;

// Base UI radios synthesize pointer clicks; jsdom does not ship PointerEvent.
// Node-environment tests have no MouseEvent, so leave those alone.
if (
  typeof globalThis.PointerEvent === 'undefined' &&
  typeof globalThis.MouseEvent !== 'undefined'
) {
  class PointerEventPolyfill extends MouseEvent {
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
    }
  }
  globalThis.PointerEvent = PointerEventPolyfill as typeof PointerEvent;
}
