"use client";

import { LoaderCircle, LogOut } from "lucide-react";
import { useTransition } from "react";
import { signOut } from "@/app/login/actions";

/**
 * Take this browser's push subscription away with the person who is leaving,
 * so their reminders and instructor notes stop arriving here. On a shared
 * tablet in the paddock the next person would otherwise keep seeing them.
 */
async function forgetThisDevice() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  await fetch("/api/push/subscribe", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: sub.endpoint }),
    keepalive: true,
  });
  await sub.unsubscribe();
}

export function SignOutButton({ className }: { className?: string }) {
  const [pending, start] = useTransition();
  return (
    <form
      // Works as a plain form before the page's scripts have loaded.
      action={signOut}
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          try {
            // Never keep someone signed in because the push service is slow to answer.
            await Promise.race([forgetThisDevice(), new Promise((done) => setTimeout(done, 2500))]);
          } catch {
            /* signing out matters more than tidying up */
          }
          await signOut();
        });
      }}
    >
      <button
        disabled={pending}
        className="flex h-12 w-full items-center justify-center gap-2 rounded-[12px] border border-line-strong bg-surface text-[15px] font-semibold hover:bg-sunk disabled:opacity-60"
      >
        {pending ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <LogOut className="size-4" aria-hidden />} Sign out
      </button>
    </form>
  );
}
