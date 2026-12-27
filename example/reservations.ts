import express, { type Request, type Response } from "express";

const available = 3;

function reserve(req: Request<{}, string, { seats?: unknown }>, res: Response<string>) {
  const seats = req.body?.seats;
  if (typeof seats !== "number" || !Number.isInteger(seats) || seats < 1) {
    return res.status(400).type("text").send("Enter a positive whole number of seats.");
  }
  if (seats > 4) {
    return res.status(400).type("text").send("Booking limit exceeded.");
  }
  if (seats > available) {
    return res.status(409).type("text").send("Not enough seats available.");
  }
  return res.type("text").send("Booking confirmed.");
}

export const app = express();
app.use(express.json());
app.post("/api/bookings", reserve);
