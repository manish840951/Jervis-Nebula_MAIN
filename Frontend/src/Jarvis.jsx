import React, { useState, useRef, useEffect } from 'react';
import { Howl } from 'howler';
import { v4 as uuidv4 } from 'uuid';
import "./Jarvis.css"
import dotenv from 'dotenv';
dotenv.config();

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const recognition = new SpeechRecognition();
recognition.lang = 'en-US';
recognition.interimResults = false;

export default function Jarvis() {
  const [userInput, setUserInput] = useState('');
  const [conversation, setConversation] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [isBotSpeaking, setIsBotSpeaking] = useState(false);
  const [pendingAction, setPendingAction] = useState(null);
  const [pendingFolderName, setPendingFolderName] = useState('');
  const messagesEndRef = useRef(null);

  const GEMINI_API_KEY = process.env.REACT_APP_GEMINI_API_KEY;
  const OPENWEATHER_API_KEY = process.env.REACT_APP_OPENWEATHER_API_KEY;

  
  const sounds = {
    beep: new Howl({ src: ['/sounds/beep.mp3'] }),
    typing: new Howl({ src: ['/sounds/typing.wav'], loop: true, volume: 0.5 }),
    hum: new Howl({ src: ['/sounds/hum.mp3'], loop: true, volume: 0.2 }),
    voiceActive: new Howl({ src: ['/sounds/voice-active.wav'] }),
    voiceDeactive: new Howl({ src: ['/sounds/voice-deactive.wav'] }),
    speechProcess: new Howl({ src: ['/sounds/speech-process.wav'], loop: true })
  };

  useEffect(() => {
    recognition.onresult = (event) => {
      const transcript = event.results[0][0].transcript;
      setIsListening(false);
      sendMessage(transcript);
    };

    recognition.onerror = (event) => {
      console.error('Mic error:', event.error);
      setIsListening(false);
    };

    sounds.hum.play();
    return () => {
      sounds.hum.stop();
      sounds.speechProcess.stop();
    };
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [conversation]);

  useEffect(() => {
    const lastMessage = conversation[conversation.length - 1];
    if (lastMessage?.sender === 'J.A.R.V.I.S') {
      setIsBotSpeaking(true);
      const duration = Math.max(2000, lastMessage.text.length * 50);
      const timer = setTimeout(() => setIsBotSpeaking(false), duration);
      return () => clearTimeout(timer);
    }
  }, [conversation]);

  const storeMessage = async (sender, text) => {
    try {
      await fetch('http://localhost:8000/store', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          sender, 
          text, 
          id: uuidv4()
        })
      });
    } catch (err) {
      console.error('Storage error:', err);
    }
  };

  const retrieveContext = async (query) => {
    try {
      const response = await fetch('http://localhost:8000/retrieve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, topK: 15 })
      });
      const contextData = await response.json();
      return contextData || [];
    } catch (err) {
      console.error('Retrieval error:', err);
      return [];
    }
  };

  const speak = (text) => {
    const synth = window.speechSynthesis;
    const utter = new SpeechSynthesisUtterance(text);
    utter.rate = 1;
    synth.speak(utter);
  };

  const runWeatherTool = async (city) => {
    const url = `https://api.openweathermap.org/data/2.5/weather?q=${encodeURIComponent(
      city
    )}&units=metric&appid=${OPENWEATHER_API_KEY}`;
    try {
      const res = await fetch(url);
      const data = await res.json();
      return data.cod === 200
        ? `${data.main.temp}°C in ${data.name}`
        : 'unavailable';
    } catch {
      return 'unavailable';
    }
  };

  const handleSystemCommand = async (command, payload) => {
    try {
      const response = await fetch(`http://localhost:8000/${command}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      return await response.json();
    } catch (error) {
      return { success: false, error: error.message };
    }
  };

  const callGemini = async (messages) => {
    const baseUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`;
    const response = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: messages })
    });
    const data = await response.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text || 'Hmm, let me think...';
  };

  const sendMessage = async (inputText) => {
    const message = inputText || userInput.trim();
    if (!message) return;

    if (pendingAction === 'createFolder') {
      setIsLoading(true);
      try {
        const result = await handleSystemCommand('create-folder', {
          name: pendingFolderName,
          dirPath: message
        });
        const botResponse = result.success
          ? `✅ Created folder "${pendingFolderName}" at ${message}`
          : `❌ Failed to create folder: ${result.error}`;
        setConversation((prev) => [...prev, { sender: 'J.A.R.V.I.S', text: botResponse }]);
        speak(botResponse);
        await storeMessage('J.A.R.V.I.S', botResponse);
      } finally {
        setIsLoading(false);
        setPendingAction(null);
        setPendingFolderName('');
      }
      setUserInput('');
      return;
    }

    setIsLoading(true);
    setConversation((prev) => [...prev, { sender: 'User', text: message }]);
    await storeMessage('User', message);
    setUserInput('');

    try {
      const contextMessages = await retrieveContext(message);
      const historyContext = contextMessages.map((msg) => ({
        role: msg.sender === 'User' ? 'user' : 'model',
        parts: [{ text: msg.text }]
      }));

      const SYSTEM_PROMPT = `You are Jarvis, a smart AI assistant. Follow these rules:
          1. Use natural, conversational responses
          1.2 - have a sense of humor be funny and sarcastic
          -- you can do any this that a ai can do 
          2. For weather requests, use: CALL: WeatherTool(city="...")
          3. For system operations:
            - Create folder: CALL: CreateFolder (name="...", path="C:\\Users\\hunne\\OneDrive\\Desktop")  if path is mmissing or its  desktop create folder at path="C:\\Users\\hunne\\OneDrive\\Desktop"
            - Delete folder: CALL: DeleteFolder(path="...")
            - Open folder: CALL: OpenFolder(path="...")
            - Shutdown computer: CALL: Shutdown()
          4. Maintain friendly tone
          5. Keep responses concise
          6. Address Hunney by name occasionally
          7.Dont use emojis in responses keep plain text
          Relevant conversation history:
${contextMessages.map((m) => `${m.sender}: ${m.text}`).join('\n')}`;

      let messages = [
        { role: 'user', parts: [{ text: SYSTEM_PROMPT }] },
        ...historyContext,
        { role: 'user', parts: [{ text: message }] }
      ];
      
      let aiResponse = await callGemini(messages);

      const weatherMatch = aiResponse.match(
        /CALL:\s*WeatherTool\s*\(\s*city\s*=\s*["'](.+?)["']\s*\)/i
      );
      if (weatherMatch) {
        const city = weatherMatch[1];
        const weatherData = await runWeatherTool(city);
        
        messages.push(
          { role: 'model', parts: [{ text: aiResponse }] },
          { role: 'user', parts: [{ text: `Weather Result: ${weatherData}` }] }
        );
        
        aiResponse = await callGemini(messages);
      }

      const createFolderMatch = aiResponse.match(
        /CALL:\s*CreateFolder\s*\(\s*name\s*=\s*["'](.+?)["'](?:,\s*path\s*=\s*["'](.+?)["']\s*)?\)/i
      );
      if (createFolderMatch) {
        const folderName = createFolderMatch[1];
        const folderPath = createFolderMatch[2];
        if (!folderPath) {
          setPendingAction('createFolder');
          setPendingFolderName(folderName);
          aiResponse = `Sure, where would you like to create "${folderName}"? Please provide the full path.`;
        } else {
          const result = await handleSystemCommand('create-folder', {
            name: folderName,
            dirPath: folderPath
          });
          aiResponse = result.success
            ? `✅ Created folder "${folderName}" at ${folderPath}`
            : `❌ Failed to create folder: ${result.error}`;
        }
      }

      const deleteFolderMatch = aiResponse.match(
        /CALL:\s*DeleteFolder\s*\(\s*path\s*=\s*["'](.+?)["']\s*\)/i
      );
      if (deleteFolderMatch) {
        const path = deleteFolderMatch[1];
        const result = await handleSystemCommand('delete-folder', { path });
        aiResponse = result.success
          ? `✅ Deleted folder at ${path}`
          : `❌ Failed to delete folder: ${result.error}`;
      }

      const openFolderMatch = aiResponse.match(
        /CALL:\s*OpenFolder\s*\(\s*path\s*=\s*["'](.+?)["']\s*\)/i
      );
      if (openFolderMatch) {
        const path = openFolderMatch[1];
        const result = await handleSystemCommand('open-folder', { path });
        aiResponse = result.success
          ? `✅ Opened folder at ${path}`
          : `❌ Failed to open folder: ${result.error}`;
      }

      const shutdownMatch = aiResponse.match(/CALL:\s*Shutdown\s*\(\)/i);
      if (shutdownMatch) {
        const result = await handleSystemCommand('shutdown');
        aiResponse = result.success
          ? `🔄 System shutting down...`
          : `❌ Failed to shutdown: ${result.error}`;
      }

      setConversation((prev) => [...prev, { sender: 'J.A.R.V.I.S', text: aiResponse }]);
      speak(aiResponse);
      await storeMessage('J.A.R.V.I.S', aiResponse);
    } catch (err) {
      console.error('API Error:', err);
      const errorMsg = '⚠️ Temporary issue, please try again';
      setConversation((prev) => [
        ...prev,
        { sender: 'J.A.R.V.I.S', text: errorMsg }
      ]);
      speak(errorMsg);
      await storeMessage('J.A.R.V.I.S', errorMsg);
    } finally {
      setIsLoading(false);
    }
  };

  const startNewConversation = () => {
    sounds.beep.play();
    setConversation([]);
  };

  const handleMic = () => {
    if (isListening) {
      recognition.stop();
      sounds.voiceDeactive.play();
      sounds.speechProcess.stop();
      setIsListening(false);
    } else {
      sounds.voiceActive.play();
      sounds.speechProcess.play();
      recognition.start();
      setIsListening(true);
    }
  };

  return (
    <div className="container">
      {/* Robot Avatar */}
      <div className={`robot ${isListening ? 'listening' : ''} ${isBotSpeaking ? 'speaking' : ''}`}>
        <div className="robot-head">
          <div className="eyes">
            <div className="eye left-eye"></div>
            <div className="eye right-eye"></div>
          </div>
          <div className="antenna"></div>
          <div className="sound-waves">
            {[...Array(5)].map((_, i) => (
              <div key={i} className="wave" style={{ animationDelay: `${i * 0.2}s` }}></div>
            ))}
          </div>
        </div>
        <div className="robot-body">
          <div className="panel">
            <div className="grid-overlay"></div>
            <div className="status-light"></div>
          </div>
          <div className="glow"></div>
        </div>
      </div>

      {/* Terminal Interface */}
      <div className="terminal">
        <div className="scanlines"></div>
        
        <div className="terminal-header">
          <h2 className="title">
            <span className="pulse">⬤</span> J.A.R.V.I.S v3.0.1
          </h2>
          <button 
            onClick={startNewConversation} 
            className="reboot-btn"
            title="Initialize new session"
          >
            [ SYSTEM REBOOT ]
          </button>
        </div>

        <div className="messages-container">
          {conversation.map((msg, idx) => (
            <div 
              key={idx} 
              className={`message ${msg.sender}-message`}
              onMouseEnter={() => sounds.beep.play()}
            >
              <div className="message-header">
                <span className="prompt">{msg.sender}@cyberterm:~$</span>
                {msg.sender === 'J.A.R.V.I.S' && (
                  <div className="window-controls">
                    <div className="control-dot red"></div>
                    <div className="control-dot yellow"></div>
                    <div className="control-dot green"></div>
                  </div>
                )}
              </div>
              <div className="message-content">
                {msg.text.split('').map((char, i) => (
                  <span 
                    key={i} 
                    className="typed-char"
                    style={{ 
                      animationDelay: `${i * 0.03}s`,
                      textShadow: `0 0 ${Math.random() * 8}px #00ff9d`
                    }}
                  >
                    {char}
                  </span>
                ))}
              </div>
            </div>
          ))}
          
          {isLoading && (
            <div className="loading-indicator">
              <div className="processing-bars">
                {[...Array(3)].map((_, i) => (
                  <div 
                    key={i} 
                    className="bar" 
                    style={{ animationDelay: `${i * 0.2}s` }}
                  ></div>
                ))}
              </div>
              <span className="loading-text">DECRYPTING INPUT...</span>
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        <div className="input-container">
          <input
            type="text"
            className="command-input"
            placeholder=">> ENTER COMMAND..."
            value={userInput}
            onChange={(e) => {
              setUserInput(e.target.value);
              if (!sounds.typing.playing()) sounds.typing.play();
            }}
            onKeyDown={(e) => e.key === 'Enter' && sendMessage()}
            disabled={isLoading}
          />
          <button 
            onClick={sendMessage} 
            className="execute-btn" 
            disabled={isLoading}
          >
            [ EXECUTE ]
          </button>
          <button
            onClick={handleMic}
            className={`voice-btn ${isListening ? 'terminate' : ''}`}
            disabled={isLoading}
          >
            {isListening ? '[ TERMINATE ]' : '[ VOICE INPUT ]'}
          </button>
        </div>

        <div className="status-bar">
          <span>SYSTEM STATUS: {isListening ? 'VOICE_ACTIVE' : 'STANDBY'}</span>
          <span>MEMORY USAGE: {conversation.length * 2}KB</span>
          <span>NEURAL_CORE v3.0.1</span>
        </div>
      </div>
    </div>
  );
}