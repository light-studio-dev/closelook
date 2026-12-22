import type { Metadata } from "next";
import type { ReactNode } from "react";
import Script from "next/script";

import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";

import "./globals.css";

export const metadata: Metadata = {
    title: {
        default: "Север — демо Closelook",
        // Nested routes pick up the suffix. The root page is the same segment as
        // this layout, so its title is written in full in app/page.tsx.
        template: "%s — Север",
    },
    description: "Демо-сайт Next.js и Tailwind: шаблон нового проекта для hive-sandbox.",
};

// CLOS-14 вписывает тег скрипта в этот layout. До тех пор адрес можно передать
// переменной, например http://localhost:8083/ — скрипт отдаётся с корня этого порта.
const preloadSrc = process.env.NEXT_PUBLIC_ONLOOK_PRELOAD_SRC;

export default function RootLayout({ children }: { children: ReactNode }) {
    return (
        <html lang="ru">
            <body className="flex min-h-screen flex-col bg-paper font-sans text-ink antialiased">
                <SiteHeader />
                <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-12">{children}</main>
                <SiteFooter />
                {preloadSrc ? (
                    <Script
                        id="onlook-preload-script"
                        src={preloadSrc}
                        strategy="afterInteractive"
                        type="module"
                    />
                ) : null}
            </body>
        </html>
    );
}
