"use client";

import { useState, useEffect } from "react";
import { LockOpen, TriangleAlert, Loader2 } from "lucide-react";

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

// The exact word the user must type to turn encryption off.
const CONFIRM_WORD = "confirm";

export function VaultDisableDialog({
  open,
  onOpenChange,
  docTitle,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  docTitle: string;
  onConfirm: () => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setTyped("");
      setSubmitting(false);
    }
  }, [open]);

  const canSubmit = typed.trim() === CONFIRM_WORD && !submitting;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      await onConfirm();
      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !submitting && onOpenChange(o)}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <LockOpen className="h-5 w-5 text-amber-400" />
            Turn off encryption?
          </DialogTitle>
          <DialogDescription>
            &ldquo;{docTitle}&rdquo; will be decrypted and saved to the server
            as plaintext.
          </DialogDescription>
        </DialogHeader>

        <div className="flex gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200/90">
          <TriangleAlert className="h-4 w-4 shrink-0 text-amber-400" />
          <p>
            Once stored as plaintext, the server can read this document. You can
            encrypt it again later, but the plaintext copy will already have
            been saved.
          </p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="disable-confirm">
            {/* One span: Label is flex with a gap, which spaces out bare text nodes. */}
            <span>
              Type <span className="font-mono text-white">{CONFIRM_WORD}</span>{" "}
              to continue
            </span>
          </Label>
          <Input
            id="disable-confirm"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleSubmit();
            }}
            placeholder={CONFIRM_WORD}
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
            autoFocus
          />
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={handleSubmit}
            disabled={!canSubmit}
            className="gap-1.5"
          >
            {submitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Turning off…
              </>
            ) : (
              "Turn off encryption"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
