import type { LoginDictionary } from "../pt-BR/login";

const login: LoginDictionary = {
  title: "Entrar",
  lead: "Tu central telefónica, operada por agentes de IA.",
  email: "Correo",
  password: "Contraseña",
  submit: "Entrar",
  forgot: "¿Olvidaste la contraseña? Quien instaló DeskVoice puede crear otra con el instalador.",
  sso: {
    invalid: "No se pudo entrar con este acceso. Abre la central de voz de nuevo desde Atendimento Único.",
    expired: "Tu acceso venció. Abre la central de voz de nuevo desde Atendimento Único.",
    used: "Este acceso ya se usó. Abre la central de voz de nuevo desde Atendimento Único.",
    organization_unavailable: "La central de voz de esta empresa no está disponible ahora. Habla con quien administra Atendimento Único.",
  },
  story: ["Entra una llamada.", "El agente atiende, consulta y actúa.", "Cuando hace falta, te pregunta.", "La persona sigue atendida."],
};

export default login;
