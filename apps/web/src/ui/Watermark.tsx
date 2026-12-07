import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../api.js';

/** How many times the line repeats across the screen. */
const REPEATS = 30;

const stamp = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

/*
 * Over a sensitive screen: the name of who is looking, the date and time, and the address the
 * server sees. A browser cannot stop a screenshot or a phone pointed at the screen; this makes
 * any copy say where it came from. It never takes a click, is not read aloud, and is printed too.
 */
export function Watermark(): ReactNode {
  const me = useQuery({ queryKey: ['me'], queryFn: api.me, retry: false });
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(new Date());
    }, 30_000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);
  if (me.data === undefined) return null;
  const line = [me.data.user.name, stamp.format(now), me.data.address].join(' · ');
  return (
    <div className="watermark" aria-hidden="true" data-testid="watermark">
      {Array.from({ length: REPEATS }, (_, index) => (
        <span key={index}>{line}</span>
      ))}
    </div>
  );
}
