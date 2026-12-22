"use client";

import { useState } from "react";

import { SaveButton } from "@/components/save-button";

type Kind = "all" | "lamps" | "tables" | "textiles";

function FilterButton({
    pressed,
    label,
    onSelect,
}: {
    pressed: boolean;
    label: string;
    onSelect: () => void;
}) {
    return (
        <button
            type="button"
            aria-pressed={pressed}
            onClick={onSelect}
            className="rounded-full border border-line bg-card px-4 py-2 text-sm font-medium text-ink aria-pressed:border-ink aria-pressed:bg-ink aria-pressed:text-paper"
        >
            {label}
        </button>
    );
}

export function Catalog() {
    const [kind, setKind] = useState<Kind>("all");
    const show = (item: Exclude<Kind, "all">) => kind === "all" || kind === item;

    return (
        <div className="flex flex-col gap-8">
            <div className="flex flex-wrap gap-3">
                <FilterButton pressed={kind === "all"} label="Все" onSelect={() => setKind("all")} />
                <FilterButton pressed={kind === "lamps"} label="Лампы" onSelect={() => setKind("lamps")} />
                <FilterButton pressed={kind === "tables"} label="Столы" onSelect={() => setKind("tables")} />
                <FilterButton pressed={kind === "textiles"} label="Ткани" onSelect={() => setKind("textiles")} />
            </div>

            <div className="grid gap-6 md:grid-cols-2">
                {show("lamps") ? (
                    <article className="flex flex-col gap-4 rounded-2xl border border-line bg-card p-6 shadow-sm">
                        <p className="text-sm font-medium text-copper">Лампа</p>
                        <h2 className="text-2xl font-semibold text-ink">Настольная «Угол»</h2>
                        <p className="leading-relaxed text-stone-700">
                            Латунное основание и бумажный абажур. Свет падает узким конусом на стол.
                        </p>
                        <p className="text-lg font-semibold text-ink">18 400 ₽</p>
                        <SaveButton />
                    </article>
                ) : null}
                {show("lamps") ? (
                    <article className="flex flex-col gap-4 rounded-2xl border border-line bg-card p-6 shadow-sm">
                        <p className="text-sm font-medium text-copper">Лампа</p>
                        <h2 className="text-2xl font-semibold text-ink">Подвес «Линия»</h2>
                        <p className="leading-relaxed text-stone-700">
                            Длинный шнур и плоский диск. Вешается над столом, не над проходом.
                        </p>
                        <p className="text-lg font-semibold text-ink">24 900 ₽</p>
                        <SaveButton />
                    </article>
                ) : null}
                {show("tables") ? (
                    <article className="flex flex-col gap-4 rounded-2xl border border-line bg-card p-6 shadow-sm">
                        <p className="text-sm font-medium text-copper">Стол</p>
                        <h2 className="text-2xl font-semibold text-ink">Стол «Поле»</h2>
                        <p className="leading-relaxed text-stone-700">
                            Ясень, низкие ножки, столешница на двоих. Край обработан маслом.
                        </p>
                        <p className="text-lg font-semibold text-ink">62 000 ₽</p>
                        <SaveButton />
                    </article>
                ) : null}
                {show("textiles") ? (
                    <article className="flex flex-col gap-4 rounded-2xl border border-line bg-card p-6 shadow-sm">
                        <p className="text-sm font-medium text-copper">Ткань</p>
                        <h2 className="text-2xl font-semibold text-ink">Лён «Мох»</h2>
                        <p className="leading-relaxed text-stone-700">
                            Плотный лён зелёно-серого цвета. Продаётся метражом, край не осыпается.
                        </p>
                        <p className="text-lg font-semibold text-ink">4 200 ₽</p>
                        <SaveButton />
                    </article>
                ) : null}
            </div>
        </div>
    );
}
