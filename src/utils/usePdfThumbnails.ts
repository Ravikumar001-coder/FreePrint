import { useState, useEffect } from 'react';
import * as pdfjsLib from 'pdfjs-dist';

// The worker ships with the app (Vite emits it as an asset and gives us its URL), so it always
// matches the installed pdfjs version and works offline and on http. It used to be loaded from
// "//unpkg.com/...", which fails on http (and depends on a third-party CDN on https).
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export function usePdfThumbnails(pdfFileBytes: ArrayBuffer | null) {
  const [thumbnails, setThumbnails] = useState<string[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);

  useEffect(() => {
    let isMounted = true;

    async function generateThumbnails() {
      if (!pdfFileBytes) {
        setThumbnails([]);
        return;
      }

      setIsGenerating(true);
      try {
        // Clone the ArrayBuffer to prevent pdf.js from transferring ownership to the worker
        // and detaching the original buffer, which would break pdf-lib compilation later
        const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(pdfFileBytes.slice(0)) });
        const pdf = await loadingTask.promise;
        const numPages = pdf.numPages;
        
        const newThumbnails: string[] = [];

        for (let i = 1; i <= numPages; i++) {
          if (!isMounted) break;
          
          const page = await pdf.getPage(i);
          
          // Render at a higher scale for readable text, but keep it balanced
          const viewport = page.getViewport({ scale: 1.5 });
          
          const canvas = document.createElement('canvas');
          const context = canvas.getContext('2d');
          
          if (!context) continue;

          canvas.height = viewport.height;
          canvas.width = viewport.width;

          const renderContext = {
            canvasContext: context,
            viewport: viewport
          };

          await page.render(renderContext as any).promise;
          
          if (isMounted) {
            newThumbnails.push(canvas.toDataURL('image/jpeg', 0.9)); // Higher quality JPEG
          }
        }

        if (isMounted) {
          setThumbnails(newThumbnails);
        }
      } catch (error) {
        console.error("Error generating PDF thumbnails:", error);
      } finally {
        if (isMounted) {
          setIsGenerating(false);
        }
      }
    }

    generateThumbnails();

    return () => {
      isMounted = false;
    };
  }, [pdfFileBytes]);

  return { thumbnails, isGenerating };
}
