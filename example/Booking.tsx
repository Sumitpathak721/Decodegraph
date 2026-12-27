import type { SubmitEvent } from "react";

export function Booking() {
  async function submitBooking(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const seats = Number(new FormData(event.currentTarget).get("seats"));
    const response = await fetch("/api/bookings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seats }),
    });
    window.alert(await response.text());
  }

  return (
    <form onSubmit={submitBooking}>
      <label>Seats <input name="seats" type="number" min="1" required /></label>
      <button type="submit">Reserve seats</button>
    </form>
  );
}
