import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import { GoogleOAuthProvider } from '@react-oauth/google';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import App from './App.tsx';
import AuthModal from './components/AuthModal';
import { AuthProvider } from './auth/AuthContext';
import { PlansProvider } from './plans/PlansContext';
import { ToastProvider } from './components/ui/toast';
import { GOOGLE_CLIENT_ID } from './auth/config';
import { NotFound, Illustration } from './components/ui/not-found';
import './index.css';

function NotFoundPage() {
  return (
    <div className="relative flex flex-col w-full justify-center min-h-svh bg-background p-6 md:p-10">
      <div className="relative max-w-5xl mx-auto w-full">
        <Illustration className="absolute inset-0 w-full h-[50vh] opacity-[0.04] dark:opacity-[0.03] text-foreground" />
        <NotFound
          title="Page not found"
          description="Lost, this page is. In another system, it may be."
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* The Google button is hidden when no client id is configured; the provider still needs a value. */}
    <GoogleOAuthProvider clientId={GOOGLE_CLIENT_ID || 'google-signin-not-configured'}>
      <ToastProvider>
        <AuthProvider>
          <PlansProvider>
            <BrowserRouter>
              <Routes>
                <Route path="/" element={<App />} />
                <Route path="*" element={<NotFoundPage />} />
              </Routes>
            </BrowserRouter>
            <AuthModal />
          </PlansProvider>
        </AuthProvider>
      </ToastProvider>
    </GoogleOAuthProvider>
  </StrictMode>,
);
