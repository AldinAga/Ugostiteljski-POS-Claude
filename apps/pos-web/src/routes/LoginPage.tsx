export function LoginPage() {
  return (
    <div className="login-page">
      <div className="login-card">
        <h1>Ugostiteljski POS</h1>
        <p>Prijavite se za nastavak</p>
        <form className="login-form">
          <input
            type="text"
            placeholder="Korisničko ime"
            className="login-input"
          />
          <input
            type="password"
            placeholder="Lozinka"
            className="login-input"
          />
          <button type="submit" className="login-button">
            Prijava
          </button>
        </form>
      </div>
    </div>
  )
}
