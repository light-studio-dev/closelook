import Link from "next/link";

export function SiteHeader() {
    return (
        <header className="sticky top-0 z-10 border-b border-line bg-paper">
            <div className="mx-auto flex max-w-5xl items-center justify-between gap-6 px-6 py-4">
                <Link href="/" className="text-lg font-semibold tracking-tight text-ink">
                    Север
                </Link>
                <nav className="flex items-center gap-5 text-sm text-stone-700">
                    <Link href="/" className="hover:text-ink">
                        Главная
                    </Link>
                    <Link href="/catalog" className="hover:text-ink">
                        Каталог
                    </Link>
                    <Link href="/about" className="hover:text-ink">
                        О мастерской
                    </Link>
                </nav>
            </div>
        </header>
    );
}
