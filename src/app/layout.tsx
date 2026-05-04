import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Certarb Lead Tracker",
  description:
    "Single Pane of Glass — lead attribution, conversion, and ROI for The Certified Arborist Tree Service.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
