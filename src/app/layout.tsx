import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = { title: "Gestión del Negocio", description: "Viajes, MacBooks y cosas sueltas: costos, prorrateo y ganancia." };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="es">
      <body>{children}</body>
    </html>
  );
}
