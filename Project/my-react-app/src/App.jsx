import { useState, useEffect } from 'react';
import { useAuth, useUser } from '@clerk/clerk-react';
import './styles/globals.css';
import LandingPage from './pages/LandingPage';
import AuthPage from './pages/AuthPage';
import ChatPage from './pages/ChatPage';

export default function App() {
  const { isSignedIn, isLoaded } = useAuth();
  const { user } = useUser();
  const [page, setPage] = useState('landing');

  // Reset page to landing when user signs out
  useEffect(() => {
    if (isLoaded && !isSignedIn) {
      setPage('landing');
    }
  }, [isLoaded, isSignedIn]);

  // Don't render anything until Clerk has checked the session
  if (!isLoaded) return null;

  const userData = user
    ? { name: user.firstName || user.emailAddresses?.[0]?.emailAddress?.split('@')[0] || 'you' }
    : { name: 'you' };

  // If signed in, always show the chat page
  if (isSignedIn) {
    return <ChatPage user={userData} />;
  }

  // Otherwise, route between landing and auth
  return (
    <>
      {page === 'landing' && (
        <LandingPage
          onGetStarted={() => setPage('auth')}
          onSignIn={() => setPage('auth')}
        />
      )}
      {page === 'auth' && (
        <AuthPage
          onBack={() => setPage('landing')}
        />
      )}
    </>
  );
}