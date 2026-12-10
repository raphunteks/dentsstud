'use client';
import { Suspense, useEffect, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { api, ApiError } from '@/lib/api';
import { Card, PageHead, Skeleton } from '@/components/ui';

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Claude (Anthropic)',
  antigravity: 'Antigravity (Google AG)',
  gemini: 'Google Gemini',
  openai: 'OpenAI / Codex',
  openrouter: 'OpenRouter',
  custom_gateway: 'Custom Gateway / 9Router',
};

function ClaudeOAuthCallbackInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const handled = useRef(false);

  useEffect(() => {
    if (handled.current) return;
    handled.current = true;

    let code = searchParams.get('code');
    let state = searchParams.get('state');
    let error = searchParams.get('error');

    if (typeof window !== 'undefined' && window.location.hash) {
      const hashRaw = window.location.hash.replace(/^#\/?/, '');
      const hashParams = new URLSearchParams(hashRaw);
      code = code || hashParams.get('code');
      state = state || hashParams.get('state');
      error = error || hashParams.get('error');
      if (!state && hashRaw && !hashRaw.includes('=')) {
        state = hashRaw;
      }
    }

    if (code && code.includes('#')) {
      const parts = code.split('#');
      code = parts[0]?.trim() || '';
      if (!state && parts[1]) state = parts[1]?.trim() || '';
    }

    if (error) {
      toast.error(`Otorisasi ditolak: ${error}`);
      router.replace('/settings/claude');
      return;
    }

    if (!code || !state) {
      toast.error('Parameter callback OAuth tidak lengkap');
      router.replace('/settings/claude');
      return;
    }

    api<{ provider?: string }>(`/ai/connections/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`)
      .then((res) => {
        const label = res?.provider ? PROVIDER_LABELS[res.provider] ?? res.provider : 'Akun AI';
        toast.success(`${label} berhasil terhubung via OAuth!`);
        router.replace('/settings/claude');
      })
      .catch((e) => {
        toast.error(e instanceof ApiError ? e.message : 'Gagal menyelesaikan otorisasi OAuth');
        router.replace('/settings/claude');
      });
  }, [router, searchParams]);

  return (
    <>
      <PageHead eyebrow="Pengaturan" title="Menyambungkan Akun AI..." />
      <div className="max-w-md">
        <Card className="p-6 text-center">
          <p className="font-medium">Memproses otorisasi OAuth...</p>
          <p className="mt-2 text-sm text-muted">Mohon tunggu, kredensial sedang ditukar dan divalidasi ke server.</p>
          <Skeleton className="mt-4 h-2 w-full" />
        </Card>
      </div>
    </>
  );
}

export default function ClaudeOAuthCallbackPage() {
  return (
    <Suspense fallback={<Skeleton className="h-40 max-w-md rounded-card" />}>
      <ClaudeOAuthCallbackInner />
    </Suspense>
  );
}
