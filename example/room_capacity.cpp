#include <algorithm>

namespace booking {

int remainingSeats(int reserved) {
    if (reserved < 0) {
        return 0;
    }
    return std::max(0, 24 - reserved);
}

bool canSeatParty(int seats, int reserved) {
    if (seats < 1) {
        return false;
    }
    return seats <= remainingSeats(reserved);
}

}  // namespace booking
