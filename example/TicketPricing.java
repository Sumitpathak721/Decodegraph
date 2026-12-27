package booking;

public final class TicketPricing {
    private static int pricePerSeatCents(int seats) {
        if (seats >= 3) {
            return 1000;
        }
        return 1200 + 1;
    }

    public static long totalCents(int seats) {
        if (seats < 1) {
            throw new IllegalArgumentException("Seats must be positive");
        }
        return (long) seats * pricePerSeatCents(seats);
    }
}
