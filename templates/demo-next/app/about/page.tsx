import type { Metadata } from "next";
import Link from "next/link";

import { VisitButton } from "@/components/visit-button";

export const metadata: Metadata = {
    title: "О мастерской",
};

export default function AboutPage() {
    return (
        <div className="flex flex-col gap-16">
            <section className="flex flex-col gap-6">
                <h1 className="text-4xl font-semibold tracking-tight text-ink">О мастерской</h1>
                <p className="max-w-2xl text-lg leading-relaxed text-stone-700">
                    «Север» — вымышленная мастерская для проверки холста. Адрес и часы ниже никуда не ведут,
                    их можно выделить и перекрасить.
                </p>
                <div className="flex flex-wrap items-center gap-3">
                    <Link
                        href="/catalog"
                        className="rounded-full bg-copper px-5 py-2.5 text-sm font-medium text-paper hover:bg-copper-deep"
                    >
                        Перейти в каталог
                    </Link>
                    <VisitButton />
                </div>
            </section>

            <section className="grid gap-6 md:grid-cols-2">
                <article className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-6 shadow-sm">
                    <h2 className="text-xl font-semibold text-ink">Адрес</h2>
                    <p className="leading-relaxed text-stone-700">
                        Набережная Северной Двины, 12. Вход со двора, вторая дверь после арки.
                    </p>
                </article>
                <article className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-6 shadow-sm">
                    <h2 className="text-xl font-semibold text-ink">Часы</h2>
                    <p className="leading-relaxed text-stone-700">
                        Вторник — суббота, с 11 до 19. Понедельник мастерская закрыта, печь остывает.
                    </p>
                </article>
            </section>

            <section className="flex flex-col gap-6">
                <h2 className="text-2xl font-semibold text-ink">Как устроен заказ</h2>
                <div className="grid gap-6 md:grid-cols-3">
                    <article className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-6 shadow-sm">
                        <p className="text-sm font-medium text-copper">Шаг 1</p>
                        <h3 className="text-xl font-semibold text-ink">Выбор</h3>
                        <p className="leading-relaxed text-stone-700">Карточка из каталога или свой размер.</p>
                    </article>
                    <article className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-6 shadow-sm">
                        <p className="text-sm font-medium text-copper">Шаг 2</p>
                        <h3 className="text-xl font-semibold text-ink">Проба</h3>
                        <p className="leading-relaxed text-stone-700">Образец ткани или эскиз лампы за неделю.</p>
                    </article>
                    <article className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-6 shadow-sm">
                        <p className="text-sm font-medium text-copper">Шаг 3</p>
                        <h3 className="text-xl font-semibold text-ink">Сборка</h3>
                        <p className="leading-relaxed text-stone-700">Готовая вещь остаётся в мастерской до выдачи.</p>
                    </article>
                </div>
            </section>
        </div>
    );
}
