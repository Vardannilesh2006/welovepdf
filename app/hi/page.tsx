import React from "react";
import Home from "../(english)/page";

export const metadata = {
  title: "WeLovePDF — 100% सुरक्षित और मुफ्त इन-ब्राउज़र पीडीएफ टूल्स",
  description: "WeLovePDF सभी 63+ पीडीएफ टूल्स मुफ्त में प्रदान करता है - पीडीएफ मर्ज, स्प्लिट, कंप्रेस, कनवर्ट, ओसीआर और पासवर्ड सुरक्षा। 100% सुरक्षित, स्थानीय और शून्य सर्वर अपलोड।",
  alternates: {
    canonical: "https://www.welovepdf.best/hi",
    languages: {
      en: "https://www.welovepdf.best",
      hi: "https://www.welovepdf.best/hi",
      "x-default": "https://www.welovepdf.best",
    }
  },
  openGraph: {
    title: "WeLovePDF — 100% सुरक्षित और मुफ्त इन-ब्राउज़र पीडीएफ टूल्स",
    description: "WeLovePDF सभी 63+ पीडीएफ टूल्स मुफ्त में प्रदान करता है - पीडीएफ मर्ज, स्प्लिट, कंप्रेस, कनवर्ट, ओसीआर और पासवर्ड सुरक्षा।",
    url: "https://www.welovepdf.best/hi",
    siteName: "WeLovePDF",
    locale: "hi_IN",
    type: "website",
    images: [{ url: "https://www.welovepdf.best/og-image.png", width: 1200, height: 630, alt: "WeLovePDF" }],
  },
  twitter: {
    card: "summary_large_image",
    images: ["https://www.welovepdf.best/og-image.png"],
  },
};

export default function HindiHome() {
  return <Home initialLang="hi" />;
}
