import React, { useEffect, useState } from 'react';
import { chamarFuncao } from '../store';

/**
 * Confirmação pelo WhatsApp (sem modelo da Meta):
 *  1. o cliente toca no botão e envia ao WhatsApp da barbearia a mensagem pronta com um código;
 *  2. o sistema responde no WhatsApp do cadastro com um código de confirmação;
 *  3. o cliente digita esse código aqui.
 * Só quem tem o WhatsApp do cadastro recebe o código de volta.
 */
type Props = {
  identificador?: string;   // celular ou e-mail digitado
  clientId?: string;        // ou o id do cliente já encontrado
  theme: 'light' | 'dark' | string;
  onConfirmado: (verificacaoId: string, codigo: string) => void;
};

const VerificacaoWhatsApp: React.FC<Props> = ({ identificador, clientId, theme, onConfirmado }) => {
  const [dados, setDados] = useState<{ verificacaoId: string; codigo: string; whatsapp: string; finalCelular: string } | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [enviou, setEnviou] = useState(false);
  const [codigo, setCodigo] = useState('');
  const [carregando, setCarregando] = useState(false);
  const light = theme === 'light';

  const iniciar = async () => {
    setErro(null); setDados(null); setEnviou(false); setCodigo('');
    try {
      const r = await chamarFuncao('iniciarVerificacao', clientId ? { clientId } : { identificador });
      setDados(r);
    } catch (e: any) {
      setErro(e.message || 'Não foi possível iniciar a confirmação.');
    }
  };

  useEffect(() => { iniciar(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [identificador, clientId]);

  const confirmar = async () => {
    if (!dados || codigo.trim().length !== 6) { setErro('Digite o código de 6 números que chegou no seu WhatsApp.'); return; }
    setCarregando(true); setErro(null);
    try {
      await chamarFuncao('conferirCodigo', { verificacaoId: dados.verificacaoId, codigo: codigo.trim() });
      onConfirmado(dados.verificacaoId, codigo.trim());
    } catch (e: any) {
      setErro(e.message || 'Código incorreto.');
    } finally { setCarregando(false); }
  };

  const caixa = `p-4 rounded-2xl border ${light ? 'bg-emerald-50 border-emerald-200' : 'bg-emerald-500/10 border-emerald-500/20'}`;
  const input = `w-full border p-5 rounded-2xl outline-none font-bold text-center tracking-[0.5em] transition-all ${light ? 'bg-zinc-50 border-zinc-300 text-zinc-900 placeholder:text-zinc-400 focus:border-blue-500' : 'bg-white/5 border-white/10 text-white focus:border-[#C58A4A]'}`;

  if (erro && !dados) {
    return (
      <div className="space-y-3">
        <div className="p-3 bg-red-500/10 border border-red-500/30 rounded-xl text-red-500 text-[10px] font-black text-center">{erro}</div>
        <button onClick={iniciar} className={`w-full text-[10px] font-black uppercase tracking-widest underline ${light ? 'text-zinc-500' : 'text-zinc-400'}`}>Tentar de novo</button>
      </div>
    );
  }
  if (!dados) return <p className={`text-[10px] font-black uppercase tracking-widest text-center ${light ? 'text-zinc-500' : 'text-zinc-400'}`}>Preparando confirmação...</p>;

  const texto = `Meu código de acesso Novo Jeito: ${dados.codigo}`;
  const link = `https://wa.me/${dados.whatsapp}?text=${encodeURIComponent(texto)}`;

  return (
    <div className="space-y-4">
      <div className={caixa}>
        <p className={`text-[10px] font-black uppercase tracking-widest mb-1 ${light ? 'text-emerald-700' : 'text-emerald-400'}`}>🔐 Confirme que o WhatsApp é seu</p>
        <p className={`text-xs font-bold ${light ? 'text-emerald-700' : 'text-emerald-300'}`}>
          1. Toque no botão e <strong>envie</strong> a mensagem pelo WhatsApp do número terminado em <strong>{dados.finalCelular}</strong>.<br />
          2. Você vai receber de volta um código de 6 números. Digite abaixo.
        </p>
      </div>
      <a href={link} target="_blank" rel="noopener noreferrer" onClick={() => setEnviou(true)}
        className="block w-full text-center bg-[#25D366] text-black py-5 rounded-2xl font-black uppercase tracking-widest text-[10px] shadow-2xl hover:scale-105 transition-all">
        ENVIAR PELO WHATSAPP
      </a>
      {enviou && (
        <>
          <input inputMode="numeric" maxLength={6} placeholder="000000" value={codigo}
            onChange={e => { setCodigo(e.target.value.replace(/\D/g, '')); setErro(null); }}
            onKeyDown={e => e.key === 'Enter' && confirmar()} className={input} />
          {erro && <div className="p-3 bg-red-500/10 border border-red-500/30 rounded-xl text-red-500 text-[10px] font-black text-center">{erro}</div>}
          <button onClick={confirmar} disabled={carregando}
            className="w-full gradiente-ouro text-black py-5 rounded-2xl font-black uppercase tracking-widest text-[10px] shadow-2xl hover:scale-105 transition-all">
            {carregando ? 'Conferindo...' : 'CONFIRMAR CÓDIGO'}
          </button>
          <button onClick={iniciar} className={`w-full text-[9px] font-black uppercase tracking-widest underline ${light ? 'text-zinc-400' : 'text-zinc-500'}`}>Não chegou? Gerar novo código</button>
        </>
      )}
    </div>
  );
};

export default VerificacaoWhatsApp;
