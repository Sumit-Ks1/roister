import type { Metadata, Viewport } from "next";
import "./globals.css";
import { Providers } from "./providers";
import { ColdStartBanner, Sidebar } from "@/components/shell";

export const metadata: Metadata = {
  title: "roister · Lead List Qualification",
  description:
    "Qualify lead lists against an ICP: preprocessing, company fit, title fit, data checks and export.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-slate-50 text-slate-900 antialiased">
        <Providers>
          <div className="flex min-h-screen flex-col md:flex-row">
            <Sidebar />
            <div className="flex min-w-0 flex-1 flex-col">
              <ColdStartBanner />
              <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
                {children}
              </main>
            </div>
          </div>
        </Providers>
      </body>
    </html>
  );
}
