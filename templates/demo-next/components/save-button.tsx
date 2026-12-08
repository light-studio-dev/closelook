"use client";

import { useState } from "react";

export function SaveButton() {
    const [saved, setSaved] = useState(false);

    return (
        <button
            type="button"
            aria-pressed={saved}
            onClick={() => setSaved((value) => !value)}
            className="self-start rounded-full border border-copper bg-card px-5 py-2.5 text-sm font-medium text-copper hover:bg-copper hover:text-paper"
        >
            {saved ? "В подборке" : "В подборку"}
        </button>
    );
}
