const login = {
  title: "Entrar",
  lead: "Sua central telefônica, operada por agentes de IA.",
  email: "E-mail",
  password: "Senha",
  submit: "Entrar",
  forgot: "Esqueceu a senha? Quem instalou o DeskVoice pode criar outra pelo instalador.",
  // A volta da entrada por passe (`/login?sso=...`): quem chega por aqui veio do Atendimento Único.
  sso: {
    invalid: "Não deu para entrar por este acesso. Abra a central de voz de novo pelo Atendimento Único.",
    expired: "Seu acesso expirou. Abra a central de voz de novo pelo Atendimento Único.",
    used: "Este acesso já foi usado. Abra a central de voz de novo pelo Atendimento Único.",
    organization_unavailable: "A central de voz desta empresa não está disponível agora. Fale com quem administra o Atendimento Único.",
  },
  story: ["Uma ligação chega.", "O agente atende, consulta e age.", "Quando precisa, ele pergunta a você.", "A pessoa segue atendida."],
};

export default login;
export type LoginDictionary = typeof login;
