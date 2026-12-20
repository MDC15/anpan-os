import React from "react";

/** The form's submit button: "Please wait…" while `loading`; also off while `disabled` (another way of signing in is under way). */
export function SubmitButton({ label, loading, disabled = false }: { label: string; loading: boolean; disabled?: boolean }) {
  return (
    <button
      type="submit"
      disabled={loading || disabled}
      className="w-full bg-amber-500 hover:bg-amber-400 disabled:opacity-50 disabled:hover:bg-amber-500
                 text-gray-950 font-semibold rounded-lg px-4 py-2 text-sm transition-colors mt-2 mb-2"
    >
      {loading ? "Please wait…" : label}
    </button>
  );
}
