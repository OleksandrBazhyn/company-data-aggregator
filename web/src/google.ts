// Google Identity Services, the parts used here:
// https://developers.google.com/identity/gsi/web/reference/js-reference
export interface GoogleId {
  initialize(config: {
    client_id: string;
    auto_select: boolean;
    callback: (response: { credential: string }) => void;
  }): void;
  renderButton(
    parent: HTMLElement,
    options: { type: 'standard'; size: 'large'; locale: string },
  ): void;
  prompt(): void;
  cancel(): void;
  disableAutoSelect(): void;
}

declare global {
  interface Window {
    google?: { accounts: { id: GoogleId } };
  }
}

const SCRIPT = 'https://accounts.google.com/gsi/client?hl=uk';
const SCRIPT_TIMEOUT_MS = 15_000;

let loading: Promise<GoogleId> | undefined;

export function loadGoogle(): Promise<GoogleId> {
  if (window.google) return Promise.resolve(window.google.accounts.id);
  loading ??= new Promise<GoogleId>((resolve, reject) => {
    const script = document.createElement('script');
    const fail = () => {
      clearTimeout(timer);
      script.remove();
      reject(new Error('Google Identity Services did not load'));
    };
    const timer = setTimeout(fail, SCRIPT_TIMEOUT_MS);
    script.src = SCRIPT;
    script.async = true;
    script.onerror = fail;
    script.onload = () => {
      if (!window.google) return fail();
      clearTimeout(timer);
      resolve(window.google.accounts.id);
    };
    document.head.append(script);
  }).finally(() => {
    loading = undefined;
  });
  return loading;
}

const listeners = new WeakMap<GoogleId, (credential: string) => void>();

/** The library is initialized once; later calls only replace the listener. */
export function listenForCredential(
  google: GoogleId,
  clientId: string,
  listener: (credential: string) => void,
): void {
  const initialized = listeners.has(google);
  listeners.set(google, listener);
  if (initialized) return;
  google.initialize({
    client_id: clientId,
    auto_select: true,
    callback: ({ credential }) => listeners.get(google)!(credential),
  });
}
