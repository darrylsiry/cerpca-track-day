"use client";

import { Check, Copy, LoaderCircle } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "@/components/toast";
import { buttonClass } from "@/components/ui";
import { newShopLink } from "../actions";

/**
 * For a form that is waiting on a shop whose email never arrived: an
 * administrator makes a fresh link and passes it to the shop. The link is shown
 * once, here, and is never shown to the driver.
 */
export function ShopLink({ id, shopName }: { id: string; shopName: string }) {
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [pending, start] = useTransition();

  if (link)
    return (
      <div className="rounded-[10px] bg-info-soft px-3 py-3">
        <p className="font-bold">Link for {shopName}</p>
        <p className="mt-0.5 text-[14px] text-ink">
          Send it to the shop yourself. It works once, and the one emailed
          earlier has stopped working. Do not pass it to the driver: the shop
          signs with it.
        </p>
        <input
          readOnly
          value={link}
          aria-label={`Link for ${shopName}`}
          className="ctl timing mt-2 text-sm"
          onFocus={(e) => e.currentTarget.select()}
        />
        <button
          type="button"
          className={buttonClass("primary", "md", "mt-2 w-full")}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(link);
              setCopied(true);
              toast("Link copied");
              setTimeout(() => setCopied(false), 2500);
            } catch {
              toast("Could not copy. Select the link and copy it by hand.", "bad");
            }
          }}
        >
          {copied ? (
            <Check className="size-4" strokeWidth={3} />
          ) : (
            <Copy className="size-4" />
          )}{" "}
          {copied ? "Copied" : "Copy link"}
        </button>
      </div>
    );

  return (
    <div>
      <button
        type="button"
        disabled={pending}
        className={buttonClass("secondary", "md", "w-full")}
        onClick={() => {
          if (
            !window.confirm(
              `Make a new link for ${shopName}? The one that was emailed stops working.`,
            )
          )
            return;
          start(async () => {
            const res = await newShopLink(id);
            if (!res.ok) toast(res.error, "bad");
            else {
              setLink(res.data?.link ?? null);
              toast(res.message ?? "New link made");
            }
          });
        }}
      >
        {pending ? (
          <LoaderCircle className="size-4 animate-spin" aria-hidden />
        ) : null}
        Make a link for the shop
      </button>
      <p className="mt-1.5 text-[13px] text-ink-2">
        Use this if the shop says the email never arrived.
      </p>
    </div>
  );
}
