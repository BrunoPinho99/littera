import { supabase } from "../supabaseClient";
import { EssayInput, Topic } from "../types";

// --- GERAÇÃO DE TEMA ---
export const generateCustomTopic = async (userInterest: string): Promise<Topic> => {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error("Usuário não autenticado.");

  const { data, error } = await supabase.functions.invoke('generate-theme', {
    headers: {
      Authorization: `Bearer ${session.access_token}`,
    },
    body: { action: 'generateCustomTopic', prompt: userInterest }
  });

  if (error || data?.error) {
    throw new Error(error?.message || data?.error || "Erro ao gerar tema");
  }

  const generateId = () => crypto.randomUUID?.() || Math.random().toString(36).substring(2);

  return {
    id: generateId(),
    title: data.title,
    supportTexts: (data.supportTexts || []).map((st: any, i: number) => ({
      ...st,
      id: String(i + 1),
    })),
  };
};

// --- CORREÇÃO DE REDAÇÃO ---
export const correctEssay = async (
  topicTitle: string,
  input: EssayInput,
  _onStream?: (text: string) => void
): Promise<{ success: boolean; essayId: string; cached?: boolean }> => {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error("Usuário não autenticado. Faça login para enviar redações.");

  const { data, error } = await supabase.functions.invoke('correct-essay', {
    headers: {
      Authorization: `Bearer ${session.access_token}`,
    },
    body: {
      topicTitle,
      input,
      classId: session.user.user_metadata?.class_id,
      schoolId: session.user.user_metadata?.school_id,
    }
  });

  if (error) {
    if (error.context && typeof error.context.json === 'function') {
      const errBody = await error.context.json().catch(() => null);
      if (errBody?.message || errBody?.error) {
        throw new Error(errBody.message || errBody.error);
      }
    }
    throw new Error(error.message || "Erro na Edge Function");
  }

  if (data?.error) {
    throw new Error(data.message || data.error);
  }

  return data as { success: boolean; essayId: string; cached?: boolean };
};

// --- GERAÇÃO DE TEMA PARA ATIVIDADE ---
export const generateAssignmentTheme = async (prompt: string): Promise<{ title: string; baseText: string }> => {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error("Usuário não autenticado.");

  const { data, error } = await supabase.functions.invoke('generate-theme', {
    headers: {
      Authorization: `Bearer ${session.access_token}`,
    },
    body: { action: 'generateAssignmentTheme', prompt }
  });

  if (error || data?.error) {
    throw new Error(error?.message || data?.error || "Erro ao gerar tema de atividade");
  }

  return data;
};

// --- CORREÇÃO DE REDAÇÃO MANUSCRITA (OCR + ENEM) ---
export const correctHandwrittenEssay = async (
  topicTitle: string,
  base64Image: string,
  mimeType: string
): Promise<{ success: boolean; essayId: string; cached?: boolean }> => {
  const input: EssayInput = { type: 'image', base64: base64Image, mimeType };
  return await correctEssay(topicTitle, input);
};

// --- CORREÇÃO DEMO (sem autenticação) ---
export const correctEssayDemo = async (
  topicTitle: string,
  input: EssayInput,
): Promise<{ success: boolean; essayId: string }> => {
  const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
  const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error('Configuração de IA/Supabase ausente neste ambiente (VITE_SUPABASE_URL / VITE_GEMINI_API_KEY).');
  }

  let res: Response;
  try {
    res = await fetch(`${supabaseUrl}/functions/v1/correct-essay`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': supabaseAnonKey,
        'Authorization': `Bearer ${supabaseAnonKey}`,
      },
      body: JSON.stringify({
        topicTitle,
        input,
        demo_mode: true,
      }),
    });
  } catch (err: any) {
    throw new Error(`Falha de conexão com o servidor de correção (${err?.message || 'Failed to fetch'}).`);
  }

  const rawText = await res.text();
  let data: any = null;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    throw new Error(`Resposta inválida do servidor (${res.status}): ${rawText.slice(0, 120) || 'vazia'}`);
  }

  if (!res.ok || data?.error) {
    throw new Error(data?.message || data?.error || `Erro ao corrigir no modo demo (${res.status}).`);
  }

  return data as { success: boolean; essayId: string };
};

export const correctHandwrittenEssayDemo = async (
  topicTitle: string,
  base64Image: string,
  mimeType: string
): Promise<{ success: boolean; essayId: string }> => {
  const input: EssayInput = { type: 'image', base64: base64Image, mimeType };
  return await correctEssayDemo(topicTitle, input);
};

export interface DirectGeminiEssayResult {
  isEssay: boolean;
  rejectionReason?: string;
  transcribedText: string;
  totalScore: number;
  generalComment: string;
  competencies: { name: string; score: number; feedback: string }[];
  strengths: string[];
  priorityImprovements: string[];
}

export const correctEssayWithGeminiDirect = async (
  topicTitle: string,
  input: EssayInput
): Promise<DirectGeminiEssayResult> => {
  const apiKey = import.meta.env.VITE_GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('VITE_GEMINI_API_KEY não configurada no .env.');
  }

  const systemPrompt = `Você é um corretor oficial da banca do ENEM. Analise a entrada enviada (imagem ou texto) sobre o tema: "${topicTitle}".

REGRAS OBRIGATÓRIAS:
1. Se a entrada for uma IMAGEM, verifique primeiro se ela contém de fato uma redação (texto dissertativo-argumentativo manuscrito ou digitado). Se for uma foto qualquer (anúncio, selfie, paisagem, objeto, meme, tela sem redação), retorne "isEssay": false e explique em "rejectionReason" que a imagem não é uma redação.
2. Se for uma redação válida ("isEssay": true):
   - Transcreva fielmente o texto completo da redação em "transcribedText" (se for texto digitado, retorne-o limpo).
   - Avalie rigorosamente nas 5 competências do ENEM (cada uma de 0 a 200, em múltiplos de 40: 0, 40, 80, 120, 160, 200).
   - "totalScore" deve ser a soma exata das 5 competências (0 a 1000).
   - Liste os pontos positivos em "strengths" e os pontos negativos / o que melhorar em "priorityImprovements".

Responda EXCLUSIVAMENTE em JSON válido com este formato exato:
{
  "isEssay": true,
  "rejectionReason": "",
  "transcribedText": "texto completo transcrito...",
  "totalScore": 800,
  "generalComment": "comentário geral detalhado...",
  "competencies": [
    { "name": "Competência 1 — Norma Padrão", "score": 160, "feedback": "detalhes..." },
    { "name": "Competência 2 — Compreensão do Tema", "score": 160, "feedback": "detalhes..." },
    { "name": "Competência 3 — Argumentação e Projeto de Texto", "score": 160, "feedback": "detalhes..." },
    { "name": "Competência 4 — Coesão Textual", "score": 160, "feedback": "detalhes..." },
    { "name": "Competência 5 — Proposta de Intervenção", "score": 160, "feedback": "detalhes..." }
  ],
  "strengths": ["ponto positivo 1", "ponto positivo 2"],
  "priorityImprovements": ["ponto negativo / melhoria 1", "ponto negativo / melhoria 2"]
}`;

  const parts: any[] = [{ text: systemPrompt }];
  if (input.type === 'image') {
    parts.push({
      inlineData: {
        mimeType: input.mimeType,
        data: input.base64,
      },
    });
  } else {
    parts.push({ text: `TEXTO DA REDAÇÃO:\n${input.content}` });
  }

  let res: Response;
  try {
    res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.2,
          },
        }),
      }
    );
  } catch (err: any) {
    throw new Error(`Falha ao conectar com a API Gemini (${err?.message || 'Failed to fetch'}).`);
  }

  const raw = await res.text();
  let json: any = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    throw new Error(`Resposta inválida da API Gemini (${res.status}).`);
  }

  if (!res.ok || json?.error) {
    throw new Error(json?.error?.message || `Erro na API Gemini (${res.status}).`);
  }

  const contentText = json?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!contentText) {
    throw new Error('A IA não retornou conteúdo.');
  }

  return JSON.parse(contentText) as DirectGeminiEssayResult;
};