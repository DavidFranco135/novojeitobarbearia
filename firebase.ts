import { initializeApp } from "firebase/app";
import { initializeFirestore } from "firebase/firestore";
import { getAuth } from "firebase/auth";
import { getFunctions } from "firebase/functions";

const firebaseConfig = {
  apiKey: "AIzaSyDx2p5tkMaeAjL6WrHNxFvK7rKZ77iFZ4w",
  authDomain: "financeiro-a7116.firebaseapp.com",
  projectId: "financeiro-a7116",
  storageBucket: "financeiro-a7116.firebasestorage.app",
  messagingSenderId: "952138197288",
  appId: "1:952138197288:web:11b60ce4a514d346ce081d"
};

// Inicializar Firebase
export const app = initializeApp(firebaseConfig);

// Inicializar e exportar serviços
// Auto-detecção de long-polling: em redes móveis que seguram a conexão em tempo real, o Firestore
// troca de método em segundos em vez de ficar esperando (era o que deixava o app lento a abrir no celular).
export const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
export const auth = getAuth(app);
export const functions = getFunctions(app, "us-central1");
