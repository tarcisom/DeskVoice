import type { LoginDictionary } from "../pt-BR/login";

const login: LoginDictionary = {
  title: "Sign in",
  lead: "Your phone system, run by AI agents.",
  email: "E-mail",
  password: "Password",
  submit: "Sign in",
  forgot: "Forgot the password? Whoever installed DeskVoice can create another one with the installer.",
  sso: {
    invalid: "We couldn't sign you in with this access. Open the voice center again from Atendimento Único.",
    expired: "Your access expired. Open the voice center again from Atendimento Único.",
    used: "This access was already used. Open the voice center again from Atendimento Único.",
    organization_unavailable: "This company's voice center is not available right now. Talk to whoever manages Atendimento Único.",
  },
  story: ["A call comes in.", "The agent answers, looks things up and acts.", "When it needs to, it asks you.", "The caller stays taken care of."],
};

export default login;
