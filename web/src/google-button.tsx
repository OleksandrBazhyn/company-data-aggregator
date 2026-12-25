import { useEffect, useRef, useState } from 'react';

import { type GoogleId, listenForCredential, loadGoogle } from './google.js';

interface Props {
  clientId: string;
  /** Whether Google may sign the user in without a click. */
  automatic: boolean;
  onCredential: (credential: string) => void;
}

export function GoogleButton({ clientId, automatic, onCredential }: Props) {
  const button = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let gone = false;
    let google: GoogleId | undefined;
    loadGoogle().then(
      (loaded) => {
        if (gone) return;
        google = loaded;
        listenForCredential(google, clientId, onCredential);
        google.renderButton(button.current!, {
          type: 'standard',
          size: 'large',
          locale: 'uk',
        });
        if (automatic) google.prompt();
      },
      () => {
        if (!gone) setFailed(true);
      },
    );
    return () => {
      gone = true;
      google?.cancel();
    };
  }, [clientId, automatic, onCredential]);

  if (failed) {
    return (
      <p role="alert">
        Не вдалося завантажити вхід Google. Перевірте з’єднання й оновіть
        сторінку.
      </p>
    );
  }
  return <div ref={button} />;
}
