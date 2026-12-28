import { useEffect, useState } from 'react';

/** Says why something is awaited, once it has taken long. */
export function SlowHint() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 5_000);
    return () => clearTimeout(timer);
  }, []);
  return (
    slow &&
    ' Сервер відповідає довше, ніж зазвичай: можливо, він прокидається.'
  );
}
