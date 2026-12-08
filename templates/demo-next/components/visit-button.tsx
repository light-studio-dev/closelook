"use client";

import { useState } from "react";

export function VisitButton() {
    const [marked, setMarked] = useState(false);

    return (
        <button
            type="button"
            aria-pressed={marked}
            onClick={() => setMarked((value) => !value)}
            className="self-start rounded-full bg-ink px-5 py-2.5 text-sm font-medium text-paper"
        >
            {marked ? "Визит отмечен" : "Отметить визит"}
        </button>
    );
}
