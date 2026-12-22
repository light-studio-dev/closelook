import type { Metadata } from "next";

import { Catalog } from "@/components/catalog";

export const metadata: Metadata = {
    title: "Каталог",
};

export default function CatalogPage() {
    return (
        <div className="flex flex-col gap-8">
            <section className="flex flex-col gap-4">
                <h1 className="text-4xl font-semibold tracking-tight text-ink">Каталог</h1>
                <p className="max-w-2xl text-lg leading-relaxed text-stone-700">
                    Четыре предмета, которые можно разобрать на карточки. Кнопки сверху оставляют на странице
                    одну группу.
                </p>
            </section>
            <Catalog />
        </div>
    );
}
