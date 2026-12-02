"use client";

import { useId, useRef, useState } from "react";
import { CheckCircle2, FileText, Upload, X } from "lucide-react";
import { cn, fmtBytes } from "@/lib/utils";
import { ProgressBar } from "./ui/primitives";

export function Dropzone({
  label,
  hint,
  accept,
  file,
  onFile,
  progress,
  error,
  disabled,
  children,
}: {
  label: string;
  hint: string;
  accept: string;
  file: File | null;
  onFile: (f: File | null) => void;
  progress: number | null;
  error?: string | null;
  disabled?: boolean;
  children?: React.ReactNode;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  return (
    <div>
      <div className="mb-1.5 text-sm font-medium text-slate-800" id={`${id}-label`}>
        {label}
      </div>
      {!file ? (
        <div
          role="button"
          tabIndex={0}
          aria-labelledby={`${id}-label`}
          onClick={() => !disabled && input.current?.click()}
          onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            const f = e.dataTransfer.files[0];
            if (f && !disabled) onFile(f);
          }}
          className={cn(
            "flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-7 text-center transition-colors",
            over
              ? "border-blue-400 bg-blue-50"
              : error
                ? "border-red-300 bg-red-50/40"
                : "border-slate-300 bg-slate-50/50 hover:border-slate-400",
          )}
        >
          <Upload className="h-6 w-6 text-slate-600" />
          <p className="mt-2 text-sm text-slate-700">
            Drag and drop your {label.includes("CSV") ? "CSV" : "ICP"} here, or{" "}
            <span className="font-medium text-blue-600 underline">choose file</span>
          </p>
          <p className="mt-0.5 text-xs text-slate-500">{hint}</p>
        </div>
      ) : (
        <div
          className={cn(
            "rounded-xl border px-4 py-3",
            error ? "border-red-300 bg-red-50/40" : "border-slate-200 bg-white",
          )}
        >
          <div className="flex items-center gap-3">
            {progress === 1 ? (
              <CheckCircle2 className="h-5 w-5 text-emerald-600" />
            ) : (
              <FileText className="h-5 w-5 text-slate-500" />
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-slate-900">{file.name}</div>
              <div className="text-xs text-slate-500">{fmtBytes(file.size)}</div>
            </div>
            {!disabled && (
              <button
                type="button"
                onClick={() => onFile(null)}
                className="rounded-md p-1 text-slate-500 hover:bg-slate-100"
                aria-label={`Remove ${file.name}`}
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
          {progress !== null && <ProgressBar value={progress * 100} className="mt-3 h-1.5" />}
          {children}
        </div>
      )}
      {error ? <p className="mt-1.5 text-sm text-red-600">{error}</p> : null}
      <input
        ref={input}
        type="file"
        accept={accept}
        className="hidden"
        onChange={(e) => {
          onFile(e.target.files?.[0] ?? null);
          e.target.value = "";
        }}
      />
    </div>
  );
}
