"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/** Keeps an open dashboard current; each refresh also lets the server start a due Jira sync. */
export function AutoRefresh({ minutes = 5 }: { minutes?: number }) {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, minutes * 60_000);
    return () => clearInterval(id);
  }, [router, minutes]);
  return null;
}
