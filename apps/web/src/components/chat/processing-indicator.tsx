"use client";

import { useEffect, useState } from "react";
import { CHAT_TEXTS, elapsedText } from "../../domain/chat-texts";
import styles from "./chat.module.css";

// Indicador de processamento (F8b): texto neutro com role="status", sem nenhum texto do agent. O tempo
// decorrido fica fora da região viva (aria-hidden), para não ser anunciado a cada segundo; sem
// percentual (o turno leva de cerca de 40 s a cerca de 100 s, ADR-011, medição do R-W4).
export function ProcessingIndicator({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <p className={styles.status}>
      <span role="status">{CHAT_TEXTS.processing}</span> <span aria-hidden="true">{elapsedText(Math.max(0, Math.floor((now - startedAt) / 1000)))}</span>
    </p>
  );
}
