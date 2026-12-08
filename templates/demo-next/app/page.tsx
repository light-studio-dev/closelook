import type { Metadata } from "next";
import Link from "next/link";

import { SaveButton } from "@/components/save-button";

export const metadata: Metadata = {
    title: "Главная — Север",
};

export default function HomePage() {
    return (
        <div className="flex flex-col gap-16">
            <section className="flex flex-col gap-6">
                <p className="text-sm font-medium uppercase tracking-widest text-copper">Демо-сайт Closelook</p>
                <h1 className="max-w-3xl text-4xl font-semibold tracking-tight text-ink md:text-5xl">
                    Предметы для тихих комнат
                </h1>
                <p className="max-w-2xl text-lg leading-relaxed text-stone-700">
                    Небольшой сайт мастерской «Север». На холсте можно выделить заголовок, кнопку или карточку
                    и поменять им оформление.
                </p>
                <div className="flex flex-wrap items-center gap-3">
                    <Link
                        href="/catalog"
                        className="rounded-full bg-copper px-5 py-2.5 text-sm font-medium text-paper hover:bg-copper-deep"
                    >
                        Смотреть каталог
                    </Link>
                    <SaveButton />
                </div>
            </section>

            <section className="flex flex-col gap-6">
                <h2 className="text-2xl font-semibold text-ink">Три направления</h2>
                <div className="grid gap-6 md:grid-cols-3">
                    <article className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-6 shadow-sm">
                        <h3 className="text-xl font-semibold text-ink">Лампы</h3>
                        <p className="leading-relaxed text-stone-700">
                            Настольные и подвесные. Тёплый свет, медные детали, бумага абажура.
                        </p>
                        <Link href="/catalog" className="text-sm font-medium text-copper hover:text-copper-deep">
                            Открыть лампы
                        </Link>
                    </article>
                    <article className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-6 shadow-sm">
                        <h3 className="text-xl font-semibold text-ink">Столы</h3>
                        <p className="leading-relaxed text-stone-700">
                            Низкие столы из ясеня. Столешница без лишнего шва, край слегка скруглён.
                        </p>
                        <Link href="/catalog" className="text-sm font-medium text-copper hover:text-copper-deep">
                            Открыть столы
                        </Link>
                    </article>
                    <article className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-6 shadow-sm">
                        <h3 className="text-xl font-semibold text-ink">Ткани</h3>
                        <p className="leading-relaxed text-stone-700">
                            Лён и шерсть спокойных цветов. Метраж режем в мастерской, не на складе.
                        </p>
                        <Link href="/catalog" className="text-sm font-medium text-copper hover:text-copper-deep">
                            Открыть ткани
                        </Link>
                    </article>
                </div>
            </section>
        </div>
    );
}
